import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import postgres from "postgres";

const testDatabaseUrl = process.env.TEST_DATABASE_URL?.trim();

if (!testDatabaseUrl) {
  test("sandbox limits decoupled ceiling integration requires TEST_DATABASE_URL (skipped)", {
    skip: "TEST_DATABASE_URL is not set",
  }, () => {});
} else {
  test("#1534 sandbox default vs hard ceiling, global/project RoleConfig layering, security flags, and frozen snapshots", async () => {
    const adminUrl = new URL(testDatabaseUrl);
    adminUrl.pathname = "/postgres";
    adminUrl.search = "";
    const admin = postgres(adminUrl.toString(), { max: 1 });
    const databaseName = `deepsonar_sandbox_limits_${process.pid}_${Date.now()}_${randomUUID().slice(0, 8)}`;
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
      process.env.DEEPSONAR_MASTER_KEY = "00".repeat(32);
      process.env.AGENT_MODE = "fake";
      process.env.DEEPSONAR_SANDBOX_CPU = "2";
      process.env.DEEPSONAR_SANDBOX_MEMORY_MIB = "2048";
      process.env.DEEPSONAR_SANDBOX_PIDS = "512";
      process.env.DEEPSONAR_SANDBOX_MAX_CPU = "4";
      process.env.DEEPSONAR_SANDBOX_MAX_MEMORY_MIB = "4096";
      process.env.DEEPSONAR_SANDBOX_MAX_PIDS = "1024";

      const [fastifyModule, websocketModule, dbModule, routesModule, snapshotModule] = await Promise.all([
        import("fastify"),
        import("@fastify/websocket"),
        import("./db.js"),
        import("./routes.js"),
        import("./domains/role-runtime-snapshot/application.js"),
      ]);
      const { default: Fastify } = fastifyModule;
      const { default: websocket } = websocketModule;
      const { migrate, sql } = dbModule;
      const { registerRoutes } = routesModule;
      const { resolveAgentSnapshotForJob } = snapshotModule;
      endSql = () => sql.end({ timeout: 5 });
      await migrate();

      const app = Fastify({ logger: false });
      await app.register(websocket);
      registerRoutes(app);
      await app.ready();
      closeApp = () => app.close();

      const projectId = randomUUID();
      await sql`INSERT INTO projects (id, name) VALUES (${projectId}, 'sandbox-limits-1534')`;
      const [testRole] = await sql`SELECT id FROM agent_roles WHERE name = 'test'`;
      const [auditRole] = await sql`SELECT id FROM agent_roles WHERE name = 'audit'`;
      assert.ok(testRole?.id && auditRole?.id);
      const testRoleId = String(testRole.id);
      const auditRoleId = String(auditRole.id);

      // 1. Default roles stay at platform defaults (2 / 2048 / 512) with locked security flags.
      const defaultAudit = await resolveAgentSnapshotForJob(sql as never, projectId, "audit");
      assert.deepEqual(defaultAudit.sandbox_limits, {
        cpu: 2,
        memoryMiB: 2048,
        pidsLimit: 512,
        capDropAll: true,
        noNewPrivileges: true,
      });

      // 2. Admin can raise global `test` RoleConfig within platform hard ceiling (4 / 4096 / 1024).
      const globalRaise = await app.inject({
        method: "PUT",
        url: `/role-configs/global/${testRoleId}`,
        payload: {
          runtime_image_key: "deepsonar-kali-minimal",
          sandbox_limits: { cpu: 4, memoryMiB: 4096, pidsLimit: 1024 },
        },
      });
      assert.equal(globalRaise.statusCode, 200, globalRaise.payload);
      assert.deepEqual(JSON.parse(globalRaise.payload).sandbox_limits_json, {
        cpu: 4,
        memoryMiB: 4096,
        pidsLimit: 1024,
      });

      const raisedTest = await resolveAgentSnapshotForJob(sql as never, projectId, "test");
      assert.deepEqual(raisedTest.sandbox_limits, {
        cpu: 4,
        memoryMiB: 4096,
        pidsLimit: 1024,
        capDropAll: true,
        noNewPrivileges: true,
      });
      // Other roles unaffected.
      const auditAfterGlobalTest = await resolveAgentSnapshotForJob(sql as never, projectId, "audit");
      assert.equal(auditAfterGlobalTest.sandbox_limits.memoryMiB, 2048);

      // 3. Freeze a historical Job with the 4 / 4096 / 1024 snapshot to prove immutability later.
      const frozenJobId = randomUUID();
      await sql`
        INSERT INTO jobs (id, project_id, job_type, status, agent_snapshot_json)
        VALUES (${frozenJobId}, ${projectId}, 'test', 'succeeded', ${sql.json(raisedTest as never)})`;

      // 4. Over-ceiling writes on both global and project RoleConfigs fail with SANDBOX_LIMITS_EXCEED_PLATFORM.
      const globalOver = await app.inject({
        method: "PUT",
        url: `/role-configs/global/${auditRoleId}`,
        payload: { sandbox_limits: { cpu: 8 } },
      });
      assert.equal(globalOver.statusCode, 400, globalOver.payload);
      assert.equal(JSON.parse(globalOver.payload).error_code, "SANDBOX_LIMITS_EXCEED_PLATFORM");

      const projectOver = await app.inject({
        method: "PUT",
        url: `/projects/${projectId}/role-configs/${testRoleId}`,
        payload: { sandbox_limits: { memoryMiB: 8192 } },
      });
      assert.equal(projectOver.statusCode, 400, projectOver.payload);
      assert.equal(JSON.parse(projectOver.payload).error_code, "SANDBOX_LIMITS_EXCEED_PLATFORM");

      // 5. Server-owned capability flags cannot be relaxed on global or project RoleConfig.
      for (const [url, payload] of [
        [`/role-configs/global/${testRoleId}`, { sandbox_limits: { capDropAll: false } }],
        [`/projects/${projectId}/role-configs/${testRoleId}`, { sandbox_limits: { noNewPrivileges: false } }],
      ] as const) {
        const res = await app.inject({ method: "PUT", url, payload });
        assert.equal(res.statusCode, 400, res.payload);
      }

      // 6. Project RoleConfig tightens CPU while inheriting global memory and PIDs.
      const projectTighten = await app.inject({
        method: "PUT",
        url: `/projects/${projectId}/role-configs/${testRoleId}`,
        payload: { sandbox_limits: { cpu: 2 } },
      });
      assert.equal(projectTighten.statusCode, 200, projectTighten.payload);
      const tightenedTest = await resolveAgentSnapshotForJob(sql as never, projectId, "test");
      assert.deepEqual(tightenedTest.sandbox_limits, {
        cpu: 2,
        memoryMiB: 4096,
        pidsLimit: 1024,
        capDropAll: true,
        noNewPrivileges: true,
      });

      // 7. Historical frozen Job snapshot remains unchanged after subsequent RoleConfig updates.
      const [frozenJob] = await sql`SELECT agent_snapshot_json FROM jobs WHERE id = ${frozenJobId}`;
      const frozenLimits = (frozenJob.agent_snapshot_json as { sandbox_limits: Record<string, unknown> }).sandbox_limits;
      assert.deepEqual(frozenLimits, {
        cpu: 4,
        memoryMiB: 4096,
        pidsLimit: 1024,
        capDropAll: true,
        noNewPrivileges: true,
      });
    } finally {
      if (closeApp) await closeApp().catch(() => undefined);
      if (endSql) await endSql().catch(() => undefined);
      if (databaseCreated) await admin.unsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`).catch(() => undefined);
      await admin.end().catch(() => undefined);
    }
  });
}
