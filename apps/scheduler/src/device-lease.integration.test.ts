import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import http from "node:http";
import test from "node:test";
import postgres from "postgres";

const testDatabaseUrl = process.env.TEST_DATABASE_URL?.trim();

if (testDatabaseUrl) {
  test("device lease lifecycle is authorized, exclusive, audited and reaped", async (t) => {
    const adminUrl = new URL(testDatabaseUrl);
    adminUrl.pathname = "/postgres";
    const admin = postgres(adminUrl.toString(), { max: 1 });
    const databaseName = `deepsonar_device_${process.pid}_${Date.now()}_${randomUUID().slice(0, 8)}`;
    const targetUrl = new URL(testDatabaseUrl);
    targetUrl.pathname = `/${databaseName}`;
    targetUrl.search = "";
    let databaseCreated = false;
    let endSql: (() => Promise<unknown>) | null = null;
    let server: http.Server | null = null;
    const brokerCalls: Array<{ path: string; body: Record<string, unknown> }> =
      [];
    const leaseTtlSec = 600;
    let beforeGrant: (() => Promise<void>) | undefined;
    let brokerLeaseId = "";
    let invalidId: string | undefined;
    let wrongTransport = false;
    const active = new Map<string, string>();
    const assertReturned = (reason: string) => {
      const last = brokerCalls.filter((call) => call.path === "/lease/release").at(-1);
      assert.equal(last?.body.reason, reason);
      assert.equal(last?.body.lease_id, brokerLeaseId);
      assert.equal(active.size, 0, "Broker 仍占用设备");
    };

    // 独占账本只按签发的原始 ID 归还。错配时设备仍忙，不能靠下一次申请覆盖旧租约。
    server = http.createServer((request, response) => {
      let raw = "";
      request.on("data", (chunk) => {
        raw += String(chunk);
      });
      request.on("end", async () => {
        const body: Record<string, unknown> = raw ? JSON.parse(raw) : {};
        brokerCalls.push({ path: request.url ?? "", body });
        response.setHeader("content-type", "application/json");
        if (request.url === "/rig/devices") {
          response.writeHead(200).end(JSON.stringify({ revision: 1, mode: "platform" }));
          return;
        }
        if (request.url === "/lease/acquire") {
          await beforeGrant?.();
          const transport = wrongTransport || body.transport === "hdc" ? "hdc" : "adb";
          const key = String(body.device_key ?? (transport === "hdc" ? "target-oh-1" : "rig-1"));
          if ([...active.values()].includes(key)) {
            response.writeHead(409).end();
            return;
          }
          brokerLeaseId = invalidId ?? randomUUID();
          active.set(brokerLeaseId, key);
          response.writeHead(201).end(
            JSON.stringify({
              lease_id: brokerLeaseId,
              device_key: key,
              model: transport === "hdc" ? null : "Pixel-7",
              transport,
              endpoint: {
                transport,
                host: "127.0.0.1",
                port: transport === "hdc" ? 8710 : 5037,
                env: {},
              },
              token: "v1.fake-payload.fake-signature",
              expires_at: new Date(
                Date.now() + leaseTtlSec * 1000,
              ).toISOString(),
            }),
          );
          return;
        }
        if (request.url === "/lease/release") {
          const released = typeof body.lease_id === "string" && active.delete(body.lease_id);
          response.writeHead(200).end(JSON.stringify({ ok: true, released }));
          return;
        }
        response.writeHead(404).end();
      });
    });
    await new Promise<void>((resolve) =>
      server!.listen(0, "127.0.0.1", resolve),
    );
    const brokerPort = (server.address() as { port: number }).port;

    try {
      await admin.unsafe(`CREATE DATABASE "${databaseName}"`);
      databaseCreated = true;
      process.env.DATABASE_URL = targetUrl.toString();
      process.env.AGENT_MODE = "fake";
      process.env.DEEPSONAR_AUTH_REQUIRED = "false";
      process.env.DEEPSONAR_MASTER_KEY = "22".repeat(32);
      // broker 配置必须在 device 模块（及其 config）首次 import 之前就位。
      process.env.DEEPSONAR_DEVICE_ENABLED = "true";
      // #504：平台侧显式开启 adb 与 hdc 两条 transport。
      process.env.DEEPSONAR_DEVICE_TRANSPORTS = "adb,hdc";
      process.env.DEEPSONAR_DEVICE_BROKER_URL = `http://127.0.0.1:${brokerPort}`;
      process.env.DEEPSONAR_DEVICE_BROKER_TOKEN = "broker-inbound-token";
      process.env.DEEPSONAR_DEVICE_LEASE_SECRET =
        "shared-lease-secret-0123456789abcdef";

      const [dbModule, attemptModule, deviceModule] = await Promise.all([
        import("./db.js"),
        import("./domains/job-attempt/index.js"),
        import("./domains/device/index.js"),
      ]);
      const { sql, migrate } = dbModule;
      endSql = () => sql.end({ timeout: 5 });
      await migrate();

      const projectId = randomUUID();
      const optOutProjectId = randomUUID();
      const canvasId = `device-${randomUUID()}`;
      await sql`INSERT INTO projects (id, name, config_json) VALUES (${projectId}, 'device rig', ${sql.json({ device_access_enabled: true } as never)})`;
      await sql`INSERT INTO projects (id, name, config_json) VALUES (${optOutProjectId}, 'device opt-out', ${sql.json({} as never)})`;
      await sql`INSERT INTO canvases (id, project_id, title, target_json) VALUES (${canvasId}, ${projectId}, 'device task', ${sql.json({ network_policy: { allow_egress: false } } as never)})`;
      await sql`INSERT INTO canvas_nodes (canvas_id, node_type, title, status, body_json) VALUES (${canvasId}, 'root', 'root', 'active', ${sql.json({} as never)})`;

      const insertJob = async (
        targetProjectId: string,
        targetCanvasId: string,
        roleName: string,
      ) => {
        const jobId = randomUUID();
        await sql`
          INSERT INTO jobs (id, project_id, canvas_id, type, status, payload_json, agent_snapshot_json)
          VALUES (${jobId}, ${targetProjectId}, ${targetCanvasId}, ${roleName}, 'provisioning',
                  ${sql.json({} as never)}, ${sql.json({ name: roleName } as never)})`;
        const attempt = await attemptModule.createAttempt(sql, jobId, {
          agent_cli: "pi",
          adapter_id: "pi",
          adapter_version: "1",
          runtime_image_ref: "deepsonar-mobile:test",
        });
        return { jobId, attemptId: String(attempt.id) };
      };
      const requirement = {
        transport: "adb" as const,
        key: "rig-1",
        exclusive: true,
        ttl_sec: leaseTtlSec,
        roles: ["test"],
      };
      const snapshotFor = (roleName: string) => ({
        name: roleName,
        device_requirement: requirement,
        // 设备数据面是沙箱直连 rig 端点，所以设备任务必须允许出网（#506）。
        network_policy: { allow_egress: true },
      });

      // 只有平台预先登记的设备可租：同项目 adb 和共享池 hdc 各一台。
      await sql`INSERT INTO devices (key, project_id, transport, status) VALUES
        ('rig-1', ${projectId}, 'adb', 'idle'), ('target-oh-1', NULL, 'hdc', 'idle')`;
      // 1) 授权后租到设备：端点进 env、租约 active、设备 leased，token 不落库。
      const first = await insertJob(projectId, canvasId, "test");
      const lease = await deviceModule.acquireDeviceLeaseForJob({
        jobId: first.jobId,
        attemptId: first.attemptId,
        projectId,
        snapshot: snapshotFor("test"),
        roleName: "test",
      });
      assert.ok(lease, "authorized task must acquire a lease");
      assert.equal(lease.env.ANDROID_ADB_SERVER_ADDRESS, "127.0.0.1");
      assert.equal(lease.env.ANDROID_SERIAL, "rig-1");
      assert.equal(
        brokerCalls.filter((call) => call.path === "/lease/acquire").length,
        1,
      );
      const [leaseRow] = await sql`
        SELECT id, state, endpoint_json, attempt_id FROM device_leases WHERE job_id = ${first.jobId}`;
      assert.equal(leaseRow.id, brokerLeaseId);
      assert.equal(lease.leaseId, brokerLeaseId);
      assert.equal(lease.env.DEEPSONAR_DEVICE_LEASE_ID, brokerLeaseId);
      assert.equal(leaseRow.state, "active");
      assert.equal(String(leaseRow.attempt_id), first.attemptId);
      assert.equal(
        JSON.stringify(leaseRow.endpoint_json).includes("fake-signature"),
        false,
      );
      assert.equal(
        JSON.stringify(leaseRow.endpoint_json).includes("token"),
        false,
      );
      const [leasedDevice] =
        await sql`SELECT status FROM devices WHERE key = 'rig-1'`;
      assert.equal(leasedDevice.status, "leased");

      // 2) 角色不在需求内：不占用设备。
      const hubJob = await insertJob(projectId, canvasId, "hub_reason");
      const noDevice = await deviceModule.acquireDeviceLeaseForJob({
        jobId: hubJob.jobId,
        attemptId: hubJob.attemptId,
        projectId,
        snapshot: snapshotFor("hub_reason"),
        roleName: "hub_reason",
      });
      assert.equal(noDevice, null);
      assert.equal(
        brokerCalls.filter((call) => call.path === "/lease/acquire").length,
        1,
      );

      // 3) 独占性：已租设备在请求 broker 之前拒绝。
      const second = await insertJob(projectId, canvasId, "test");
      await assert.rejects(
        () =>
          deviceModule.acquireDeviceLeaseForJob({
            jobId: second.jobId,
            attemptId: second.attemptId,
            projectId,
            snapshot: snapshotFor("test"),
            roleName: "test",
          }),
        (error: unknown) =>
          (error as { code?: string }).code === "device_not_available",
      );
      assert.equal(
        brokerCalls.filter((call) => call.path === "/lease/release").length,
        0,
      );
      const [secondLease] =
        await sql`SELECT count(*)::int AS count FROM device_leases WHERE job_id = ${second.jobId}`;
      assert.equal(secondLease.count, 0);

      // 4) 未 opt-in 项目：授权前置，broker 根本收不到请求。
      const optOutCanvasId = `device-optout-${randomUUID()}`;
      await sql`INSERT INTO canvases (id, project_id, title, target_json) VALUES (${optOutCanvasId}, ${optOutProjectId}, 'opt-out', ${sql.json({ network_policy: { allow_egress: false } } as never)})`;
      const optOut = await insertJob(optOutProjectId, optOutCanvasId, "test");
      await assert.rejects(
        () =>
          deviceModule.acquireDeviceLeaseForJob({
            jobId: optOut.jobId,
            attemptId: optOut.attemptId,
            projectId: optOutProjectId,
            snapshot: snapshotFor("test"),
            roleName: "test",
          }),
        (error: unknown) =>
          (error as { code?: string }).code === "device_not_authorized",
      );
      assert.equal(
        brokerCalls.filter((call) => call.path === "/lease/acquire").length,
        1,
      );

      // 即使 HTTP 200，错误 ID 也不能释放原租约，且必须能定位这次未命中。
      const { config } = await import("./config.js");
      const rig = config.device.rigs[0];
      assert.ok(rig);
      const missingId = randomUUID();
      const warnings: string[] = [];
      const warn = t.mock.method(console, "warn", (message: string) => warnings.push(message));
      assert.equal(await deviceModule.releaseDeviceOnBroker({
        leaseId: missingId, deviceKey: "rig-1", reason: "manual_release", rig,
      }), false);
      warn.mock.restore();
      assert.deepEqual(warnings.map((line) => JSON.parse(line)), [{
        scope: "device", operation: "release_broker_lease_missing", leaseId: missingId,
        rigId: rig.id, reason: "manual_release", released: false,
      }]);
      assert.equal(active.get(lease.leaseId), "rig-1");

      // 5) 终态释放：租约 released、设备回 idle，broker 收到释放。
      assert.equal(
        await deviceModule.releaseDeviceLeasesForJob(
          first.jobId,
          "attempt_terminal",
        ),
        1,
      );
      const [released] = await sql`
        SELECT state, release_reason FROM device_leases WHERE job_id = ${first.jobId}`;
      assert.deepEqual(released, {
        state: "released",
        release_reason: "attempt_terminal",
      });
      const [idleDevice] =
        await sql`SELECT status FROM devices WHERE key = 'rig-1'`;
      assert.equal(idleDevice.status, "idle");
      assertReturned("attempt_terminal");
      const afterTerminal = brokerCalls.length;
      // 幂等：重复释放不再改动任何行。
      assert.equal(
        await deviceModule.releaseDeviceLeasesForJob(
          first.jobId,
          "attempt_terminal",
        ),
        0,
      );

      assert.equal(brokerCalls.length, afterTerminal);

      // 6) Reaper 兜底：过期租约 → expired + 设备 idle，并留下 device_events 审计。
      const reapTarget = await insertJob(projectId, canvasId, "test");
      const reaped = await deviceModule.acquireDeviceLeaseForJob({
        jobId: reapTarget.jobId,
        attemptId: reapTarget.attemptId,
        projectId,
        snapshot: snapshotFor("test"),
        roleName: "test",
      });
      assert.ok(reaped);
      await sql`UPDATE device_leases SET expires_at = now() - interval '1 minute' WHERE id = ${reaped.leaseId}`;
      assert.equal(await deviceModule.reapExpiredDeviceLeases(), 1);
      assertReturned("expired");
      const [expired] =
        await sql`SELECT state, release_reason FROM device_leases WHERE id = ${reaped.leaseId}`;
      assert.deepEqual(expired, {
        state: "expired",
        release_reason: "expired",
      });
      const [idleAgain] =
        await sql`SELECT status FROM devices WHERE key = 'rig-1'`;
      assert.equal(idleAgain.status, "idle");
      assert.deepEqual(brokerCalls.at(-1)?.body.devices, [
        { key: "rig-1", project_id: projectId, transport: "adb", model: null },
        { key: "target-oh-1", project_id: null, transport: "hdc", model: null },
      ]);
      const events = await sql`
        SELECT action FROM device_events WHERE lease_id = ${reaped.leaseId} ORDER BY id`;
      assert.deepEqual(
        events.map((row) => row.action),
        ["lease_acquire", "lease_expired"],
      );

      // 7) 出网前置（#506）：快照未允许出网时，申请阶段就 fail closed，broker 收不到请求。
      const noEgress = await insertJob(projectId, canvasId, "test");
      await assert.rejects(
        () =>
          deviceModule.acquireDeviceLeaseForJob({
            jobId: noEgress.jobId,
            attemptId: noEgress.attemptId,
            projectId,
            snapshot: { name: "test", device_requirement: requirement },
            roleName: "test",
          }),
        (error: unknown) =>
          (error as { code?: string }).code === "device_not_authorized",
      );
      assert.equal(
        brokerCalls.filter((call) => call.path === "/lease/acquire").length,
        2,
      );
      const [noEgressLease] =
        await sql`SELECT count(*)::int AS count FROM device_leases WHERE job_id = ${noEgress.jobId}`;
      assert.equal(noEgressLease.count, 0);

      // 回收后立即让新 Job 借用；人工释放走实际管理路由。
      const borrow = async () => {
        const job = await insertJob(projectId, canvasId, "test");
        const handle = await deviceModule.acquireDeviceLeaseForJob({
          ...job, projectId, roleName: "test", snapshot: snapshotFor("test"),
        });
        assert.ok(handle);
        assert.equal(active.get(handle.leaseId), "rig-1");
        return { ...job, leaseId: handle.leaseId };
      };
      const manual = await borrow();
      const { default: Fastify } = await import("fastify");
      const { registerDeviceRoutes } = await import("./domains/device/routes.js");
      const app = Fastify();
      try {
        registerDeviceRoutes(app);
        const result = await app.inject({ method: "POST", url: `/device-leases/${manual.leaseId}/release` });
        assert.equal(result.statusCode, 200, result.payload);
        assertReturned("manual_release");
      } finally {
        await app.close();
      }
      const reuse = async () => {
        const next = await borrow();
        assert.equal(await deviceModule.releaseDeviceLeasesForJob(next.jobId, "attempt_terminal"), 1);
        assertReturned("attempt_terminal");
      };
      await reuse();

      // 传输不匹配与非规范 UUID 都在落库前拒绝，按原始 ID 归还。
      wrongTransport = true;
      await assert.rejects(borrow, /transport/);
      assertReturned("transport_mismatch");
      wrongTransport = false;
      await reuse();
      for (invalidId of ["not-a-uuid", "AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA", ` ${randomUUID()} `]) {
        await assert.rejects(borrow, /设备租约与准入记录不符/);
        assertReturned("db_rollback");
      }
      invalidId = undefined;
      await reuse();

      // 8) 冻结前置（#506）：画布声明设备需求但未允许出网 → 建 Job 阶段就拒；允许出网才附加进快照。
      const freezeNoEgressCanvas = `device-freeze-${randomUUID()}`;
      await sql`INSERT INTO canvases (id, project_id, title, target_json) VALUES (${freezeNoEgressCanvas}, ${projectId}, 'freeze no egress', ${sql.json({ network_policy: { allow_egress: false }, device_requirement: requirement } as never)})`;
      await assert.rejects(
        () =>
          deviceModule.freezeSnapshotDeviceRequirement(
            sql,
            projectId,
            freezeNoEgressCanvas,
            {
              name: "test",
              network_policy: { allow_egress: false },
            },
          ),
        (error: unknown) =>
          (error as { code?: string }).code === "device_not_authorized",
      );
      const freezeOkCanvas = `device-freeze-ok-${randomUUID()}`;
      await sql`INSERT INTO canvases (id, project_id, title, target_json) VALUES (${freezeOkCanvas}, ${projectId}, 'freeze ok', ${sql.json({ network_policy: { allow_egress: true }, device_requirement: requirement } as never)})`;
      const frozen = await deviceModule.freezeSnapshotDeviceRequirement(
        sql,
        projectId,
        freezeOkCanvas,
        {
          name: "test",
          network_policy: { allow_egress: true },
        },
      );
      assert.deepEqual(frozen.device_requirement, requirement);

      // 9) hdc transport（#504）：与 adb 同一套授权/租约/回收；env 走通用变量，不注入 ANDROID_*。
      const hdcRequirement = {
        transport: "hdc" as const,
        key: "target-oh-1",
        exclusive: true,
        ttl_sec: leaseTtlSec,
        roles: ["test"],
      };
      const hdcJob = await insertJob(projectId, canvasId, "test");
      const hdcLease = await deviceModule.acquireDeviceLeaseForJob({
        jobId: hdcJob.jobId,
        attemptId: hdcJob.attemptId,
        projectId,
        snapshot: {
          name: "test",
          device_requirement: hdcRequirement,
          network_policy: { allow_egress: true },
        },
        roleName: "test",
      });
      assert.ok(hdcLease, "hdc 需求也必须能租到设备");
      assert.equal(hdcLease.env.DEEPSONAR_DEVICE_TRANSPORT, "hdc");
      assert.equal(hdcLease.env.DEEPSONAR_DEVICE_ENDPOINT, "127.0.0.1:8710");
      assert.deepEqual(
        Object.keys(hdcLease.env).filter((key) => key.startsWith("ANDROID_")),
        [],
      );
      const [hdcDeviceRow] =
        await sql`SELECT transport, status FROM devices WHERE key = 'target-oh-1'`;
      assert.deepEqual(hdcDeviceRow, { transport: "hdc", status: "leased" });
      const [hdcLeaseRow] =
        await sql`SELECT state FROM device_leases WHERE job_id = ${hdcJob.jobId}`;
      assert.equal(hdcLeaseRow.state, "active");

      // 未实现的 transport 在授权阶段就拒（不可重试），broker 收不到请求。
      const acquiresBeforeSerial = brokerCalls.filter(
        (call) => call.path === "/lease/acquire",
      ).length;
      const serialJob = await insertJob(projectId, canvasId, "test");
      await assert.rejects(
        () =>
          deviceModule.acquireDeviceLeaseForJob({
            jobId: serialJob.jobId,
            attemptId: serialJob.attemptId,
            projectId,
            snapshot: {
              name: "test",
              device_requirement: { ...hdcRequirement, transport: "serial" },
              network_policy: { allow_egress: true },
            },
            roleName: "test",
          }),
        (error: unknown) =>
          (error as { code?: string }).code === "device_not_authorized",
      );
      assert.equal(
        brokerCalls.filter((call) => call.path === "/lease/acquire").length,
        acquiresBeforeSerial,
      );

      // 释放后 hdc 设备同样回到 idle。
      assert.equal(
        await deviceModule.releaseDeviceLeasesForJob(
          hdcJob.jobId,
          "attempt_terminal",
        ),
        1,
      );
      const [idleHdc] =
        await sql`SELECT status FROM devices WHERE key = 'target-oh-1'`;
      assert.equal(idleHdc.status, "idle");
      const [shared] = await sql`SELECT project_id FROM devices WHERE key = 'target-oh-1'`;
      assert.equal(shared.project_id, null);

      // 申请前按项目和状态筛选，不能从 broker 响应自动登记未知设备。
      const foreign = randomUUID();
      await sql`INSERT INTO projects (id, name) VALUES (${foreign}, 'private rig')`;
      await sql`INSERT INTO devices (key, project_id, transport, status) VALUES
        ('private', ${foreign}, 'adb', 'idle'), ('removed', NULL, 'adb', 'revoked'),
        ('repair', ${projectId}, 'adb', 'maintenance'), ('offline', NULL, 'adb', 'offline')`;
      const denied = await insertJob(projectId, canvasId, "test");
      const acquire = (key?: string) => deviceModule.acquireDeviceLeaseForJob({
        ...denied, projectId, roleName: "test",
        snapshot: { ...snapshotFor("test"), device_requirement: { ...requirement, key } },
      });
      const beforeDenied = brokerCalls.length;
      for (const key of ["private", "removed", "repair", "offline", "unknown"]) {
        await assert.rejects(acquire(key), { code: "device_not_available" });
      }
      assert.equal(brokerCalls.length, beforeDenied);

      // 模拟未指定设备时，broker 发放期间平台更改了归属或状态。
      for (const [owner, status] of [[foreign, "idle"], [projectId, "revoked"], [null, "maintenance"]] as const) {
        beforeGrant = async () => {
          await sql`UPDATE devices SET project_id = ${owner}, status = ${status} WHERE key = 'rig-1'`;
        };
        await assert.rejects(acquire(), { code: "device_not_available" });
        assert.deepEqual(brokerCalls.at(-2)?.body.eligible_keys, ["rig-1"]);
        assertReturned("db_rollback");
        const [row] = await sql`SELECT project_id, status FROM devices WHERE key = 'rig-1'`;
        assert.deepEqual(row, { project_id: owner, status });
        await sql`UPDATE devices SET project_id = ${projectId}, status = 'idle' WHERE key = 'rig-1'`;
      }
      // 预检后才出现的在途租约由部分唯一索引拦截，状态更新也必须回滚。
      const orphanId = randomUUID();
      beforeGrant = async () => {
        await sql`INSERT INTO device_leases (id, device_id, job_id, attempt_id, project_id, state, granted_by)
          SELECT ${orphanId}, id, ${second.jobId}, ${second.attemptId}, ${projectId}, 'pending', 'dispatcher'
          FROM devices WHERE key = 'rig-1'`;
      };
      await assert.rejects(acquire(), { code: "device_not_available" });
      assertReturned("db_rollback");
      const [rolledBack] = await sql`SELECT status FROM devices WHERE key = 'rig-1'`;
      assert.equal(rolledBack.status, "idle");
      beforeGrant = undefined;
      // 平台有在途记录而 Broker 无此租约时，保留平台释放与准入推送，并报告未命中。
      const orphanWarning = t.mock.method(console, "warn", (message: string) => warnings.push(message));
      await deviceModule.releaseDeviceLeasesForJobQuietly(second.jobId, "attempt_terminal");
      orphanWarning.mock.restore();
      assert.equal(orphanWarning.mock.callCount(), 1);
      assert.partialDeepStrictEqual(JSON.parse(warnings[1]), {
        leaseId: orphanId, reason: "attempt_terminal", released: false,
      });
      assert.equal(brokerCalls.at(-1)?.path, "/rig/devices");
      await reuse();
      const [none] = await sql`SELECT count(*)::int AS count FROM device_leases WHERE job_id = ${denied.jobId}`;
      assert.equal(none.count, 0);
      const { verifyDeviceEvidenceEntrypoints, verifyTaskDeviceCreation } = await import("./device-verification.fixture.js");
      await verifyTaskDeviceCreation(projectId);
      await verifyDeviceEvidenceEntrypoints(projectId);
    } finally {
      if (endSql) await endSql().catch(() => {});
      await new Promise<void>((resolve) => {
        if (!server) return resolve();
        server.close(() => resolve());
      });
      if (databaseCreated) {
        await admin
          .unsafe(
            `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${databaseName}' AND pid <> pg_backend_pid()`,
          )
          .catch(() => {});
        await admin
          .unsafe(`DROP DATABASE IF EXISTS "${databaseName}"`)
          .catch(() => {});
      }
      await admin.end({ timeout: 5 }).catch(() => {});
    }
  });
} else {
  test("device lease integration requires TEST_DATABASE_URL", {
    skip: "TEST_DATABASE_URL is not set; refusing to use the scheduler default database",
  }, () => {});
}
