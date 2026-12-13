import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

const testDatabaseUrl = process.env.TEST_DATABASE_URL?.trim();

if (!testDatabaseUrl) {
  test("graph_query delta PostgreSQL integration requires TEST_DATABASE_URL", { skip: "TEST_DATABASE_URL is not set" }, () => {});
} else {
  test("#1580 delta 51条分页不漏读、人工处置感知与单快照 HREV 绑定", async () => {
    const adminUrl = new URL(testDatabaseUrl);
    adminUrl.pathname = "/postgres";
    adminUrl.search = "";
    const admin = (await import("postgres")).default(adminUrl.toString(), { max: 1 });
    const databaseName = `deepsonar_delta_${process.pid}_${Date.now()}_${randomUUID().slice(0, 8)}`;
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

      const [fastifyModule, websocketModule, dbModule, routesModule, graphQueryModule, deltaModule] =
        await Promise.all([
          import("fastify"),
          import("@fastify/websocket"),
          import("./db.js"),
          import("./routes.js"),
          import("./graph-query.js"),
          import("./graph-query-delta.js"),
        ]);

      const { default: Fastify } = fastifyModule;
      const { default: websocket } = websocketModule;
      const { migrate, sql } = dbModule;
      const { registerRoutes } = routesModule;
      const { executeGraphQuery } = graphQueryModule;
      const { loadCanvasDeltaForGraphQuery } = deltaModule;

      endSql = () => sql.end({ timeout: 5 });
      await migrate();

      const app = Fastify({ logger: false });
      await app.register(websocket);
      registerRoutes(app);
      await app.ready();
      closeApp = () => app.close();

      const projectId = randomUUID();
      const canvasId = randomUUID();
      const hubJobId = randomUUID();
      const workerJobId = randomUUID();

      await sql`
        INSERT INTO projects (id, name, config_json)
        VALUES (${projectId}, 'Delta pagination & disposition integration', ${sql.json({
          rules: { hubEnabled: true, minVerifySeverity: "high" },
          roles: { enabled: ["explore", "audit"] },
        })})`;
      await sql`
        INSERT INTO canvases (id, project_id, title, target_json)
        VALUES (${canvasId}, ${projectId}, 'Delta canvas', ${sql.json({ kind: "source" } as never)})`;
      await sql`
        INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json)
        VALUES (${hubJobId}, ${projectId}, ${canvasId}, 'hub_reason', 'running', ${sql.json({ name: "hub_reason", kind: "hub" } as never)})`;
      await sql`
        INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json)
        VALUES (${workerJobId}, ${projectId}, ${canvasId}, 'audit', 'succeeded', ${sql.json({ name: "audit", kind: "role" } as never)})`;

      // 1. 插入 51 条 Fact 节点验证两页续读零漏读、零重复
      const factIds: string[] = [];
      for (let i = 1; i <= 51; i++) {
        const factId = randomUUID();
        factIds.push(factId);
        await sql`
          INSERT INTO canvas_nodes (id, canvas_id, job_id, node_type, title, body_json, status, verification_status)
          VALUES (
            ${factId}, ${canvasId}, ${workerJobId}, 'fact', ${`Fact ${i}`},
            ${sql.json({ description: `Evidence entry #${i}` } as never)}, 'open', 'unverified'
          )`;
      }

      const page1 = await executeGraphQuery({
        jobId: hubJobId,
        canvasId,
        payload: { kind: "delta", since_revision: "0", limit: 50 },
        scope: "hub",
      });
      assert.equal(page1.truncated, true);
      assert.ok(page1.next_cursor);
      // 未完整交付的第一页（has_more=true）严禁发放决策 HREV，避免 Hub 跳过第 51 条变更提交决策
      assert.equal(page1.hub_decision_revision, undefined);
      const env1 = page1.items[0] as Record<string, unknown>;
      assert.equal(env1.has_more, true);
      assert.notEqual(env1.delivered_revision, env1.upper_revision);
      const nodes1 = env1.upsert_nodes as Array<Record<string, unknown>>;
      assert.equal(nodes1.length, 50);

      const page2 = await executeGraphQuery({
        jobId: hubJobId,
        canvasId,
        payload: { kind: "delta", since_revision: String(env1.delivered_revision), limit: 50 },
        scope: "hub",
      });
      assert.equal(page2.truncated, false);
      assert.ok(page2.hub_decision_revision?.startsWith("hrev:"));
      const env2 = page2.items[0] as Record<string, unknown>;
      assert.equal(env2.has_more, false);
      assert.equal(env2.resync_required, false);
      assert.equal(env2.delivered_revision, env2.upper_revision);
      const nodes2 = env2.upsert_nodes as Array<Record<string, unknown>>;
      assert.equal(nodes2.length, 1);

      const seen = new Set([...nodes1, ...nodes2].map((n) => String(n.id)));
      assert.equal(seen.size, 51);
      for (const fid of factIds) assert.equal(seen.has(fid), true);

      // 2. 插入 Finding 后记录水位，再走真实人工处置入口只改 disposition（不碰 canvas_nodes）
      const findingNodeId = randomUUID();
      const findingId = randomUUID();
      await sql`
        INSERT INTO canvas_nodes (id, canvas_id, job_id, node_type, title, body_json, status)
        VALUES (${findingNodeId}, ${canvasId}, ${workerJobId}, 'finding', 'Auth bypass', ${sql.json({ severity: "high" } as never)}, 'open')`;
      await sql`
        INSERT INTO findings (id, project_id, job_id, node_id, title, severity, fingerprint, verify_status, disposition)
        VALUES (${findingId}, ${projectId}, ${workerJobId}, ${findingNodeId}, 'Auth bypass', 'high', 'fp-1580-disp', 'pending', 'open')`;

      const beforeDisp = await executeGraphQuery({
        jobId: hubJobId,
        canvasId,
        payload: { kind: "delta", since_revision: String(env2.delivered_revision), limit: 50 },
        scope: "hub",
      });
      const beforeEnv = beforeDisp.items[0] as Record<string, unknown>;
      const revBeforeDisposition = String(beforeEnv.delivered_revision);
      const hrevBeforeDisposition = beforeDisp.hub_decision_revision;

      // 通过既有管理接口只更新 disposition
      const patchRes = await app.inject({
        method: "PATCH",
        url: `/findings/${findingId}/disposition`,
        payload: { disposition: "rejected_fp", note: "confirmed false positive" },
      });
      assert.equal(patchRes.statusCode, 200);

      // 旧水位 delta 必须感知 disposition 变更，且 HREV 同步变化
      const afterDisp = await executeGraphQuery({
        jobId: hubJobId,
        canvasId,
        payload: { kind: "delta", since_revision: revBeforeDisposition, limit: 50 },
        scope: "hub",
      });
      const afterEnv = afterDisp.items[0] as Record<string, unknown>;
      assert.equal(afterEnv.has_changes, true);
      assert.ok(BigInt(String(afterEnv.delivered_revision)) > BigInt(revBeforeDisposition));
      assert.notEqual(afterDisp.hub_decision_revision, hrevBeforeDisposition);
      const changedFindings = afterEnv.changed_findings as Array<Record<string, unknown>>;
      assert.equal(changedFindings.length, 1);
      assert.equal(changedFindings[0]?.finding_id, findingId);
      assert.equal(changedFindings[0]?.disposition, "rejected_fp");

      // 3. 验证单快照读取直接绑定了 hubDecisionRevision
      const rawSource = await loadCanvasDeltaForGraphQuery(sql, canvasId, revBeforeDisposition, hubJobId);
      assert.equal(rawSource.hubDecisionRevision, afterDisp.hub_decision_revision);

      // 4. 验证 resync_required=true 响应也不得发放决策 HREV（且不回退读取 HREV）
      const resyncCanvasId = randomUUID();
      const resyncHubJobId = randomUUID();
      const resyncWorkerJobId = randomUUID();
      await sql`
        INSERT INTO canvases (id, project_id, title, target_json)
        VALUES (${resyncCanvasId}, ${projectId}, 'Resync delta canvas', ${sql.json({ kind: "source" } as never)})`;
      await sql`
        INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json)
        VALUES (${resyncHubJobId}, ${projectId}, ${resyncCanvasId}, 'hub_reason', 'running', ${sql.json({ name: "hub_reason", kind: "hub" } as never)})`;
      await sql`
        INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json)
        VALUES (${resyncWorkerJobId}, ${projectId}, ${resyncCanvasId}, 'audit', 'succeeded', ${sql.json({ name: "audit", kind: "role" } as never)})`;
      for (const fp of ["fp-resync-1", "fp-resync-2"]) {
        await sql`
          INSERT INTO findings (id, project_id, job_id, title, severity, fingerprint, verify_status, disposition)
          VALUES (${randomUUID()}, ${projectId}, ${resyncWorkerJobId}, ${fp}, 'high', ${fp}, 'pending', 'open')`;
      }
      const resyncRes = await executeGraphQuery({
        jobId: resyncHubJobId,
        canvasId: resyncCanvasId,
        payload: { kind: "delta", since_revision: "0", limit: 1 },
        scope: "hub",
      });
      const resyncEnv = resyncRes.items[0] as Record<string, unknown>;
      assert.equal(resyncEnv.resync_required, true);
      assert.equal(resyncEnv.delivered_revision, "0");
      assert.equal(resyncRes.hub_decision_revision, undefined);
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
