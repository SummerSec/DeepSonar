import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import postgres from "postgres";

const testDatabaseUrl = process.env.TEST_DATABASE_URL?.trim();

if (!testDatabaseUrl) {
  test("traffic-audit ingest error handling integration skipped without TEST_DATABASE_URL", { skip: true }, () => {});
} else {
  test("#2018 NUL 清洗保护 PG 写入并保留 BlobStore 原始字节，未知 attempt 外键冲突返回脱敏 410", async () => {
    const adminUrl = new URL(testDatabaseUrl);
    adminUrl.pathname = "/postgres";
    const admin = postgres(adminUrl.toString(), { max: 1, connect_timeout: 5 });
    const dbName = `traffic_ingest_err_${process.pid}_${randomUUID().replaceAll("-", "")}`;
    const isolatedUrl = new URL(testDatabaseUrl);
    isolatedUrl.pathname = `/${dbName}`;
    const blobDir = await mkdtemp(path.join(os.tmpdir(), "deepsonar-traffic-err-"));

    let dbCreated = false;
    let closeApp: (() => Promise<void>) | undefined;
    let endSql: (() => Promise<void>) | undefined;
    try {
      await admin.unsafe(`CREATE DATABASE "${dbName}"`);
      dbCreated = true;

      process.env.DATABASE_URL = isolatedUrl.toString();
      process.env.DEEPSONAR_AUTH_REQUIRED = "true";
      process.env.DEEPSONAR_MASTER_KEY = "00".repeat(32);
      process.env.AGENT_MODE = "fake";
      process.env.BLOB_STORE = "fs";
      process.env.BLOB_DIR = blobDir;

      const [fastifyMod, wsMod, dbMod, routesMod, blobMod, authMod, storeMod] = await Promise.all([
        import("fastify"),
        import("@fastify/websocket"),
        import("../../db.js"),
        import("../../routes.js"),
        import("../../blob-store/index.js"),
        import("./ingest-auth.js"),
        import("./store.js"),
      ]);

      const { default: Fastify } = fastifyMod;
      const { default: websocket } = wsMod;
      const { sql, migrate } = dbMod;
      const { registerRoutes } = routesMod;
      const { LocalBlobStore, setTrafficEvidenceBlobStoreForTests, resetTrafficEvidenceBlobStoreForTests } = blobMod;
      const { clearTrafficAuditIngestTokensForTests, issueTrafficAuditIngestToken } = authMod;
      const { openTrafficCaptureSession } = storeMod;

      endSql = async () => { await sql.end({ timeout: 5 }); };
      await migrate();

      const blobStore = new LocalBlobStore(blobDir);
      setTrafficEvidenceBlobStoreForTests(blobStore);

      const app = Fastify({ logger: false });
      await app.register(websocket);
      registerRoutes(app);
      await app.ready();
      closeApp = async () => {
        clearTrafficAuditIngestTokensForTests();
        resetTrafficEvidenceBlobStoreForTests();
        await app.close();
      };

      const projectId = randomUUID();
      const canvasId = `canvas-err-${randomUUID()}`;
      const jobId = randomUUID();
      const nulAtt = randomUUID();

      await sql`INSERT INTO projects (id, name) VALUES (${projectId}, 'Traffic Ingest Error Project')`;
      await sql`INSERT INTO canvases (id, project_id, title, target_json) VALUES (${canvasId}, ${projectId}, 'Err Canvas', ${sql.json({ network_policy: { allow_egress: true } })})`;
      await sql`INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json) VALUES (${jobId}, ${projectId}, ${canvasId}, 'audit', 'running', '{}'::jsonb)`;
      await sql`INSERT INTO job_attempts (id, job_id, attempt_no, status, phase) VALUES (${nulAtt}, ${jobId}, 1, 'active', 'agent.ready')`;
      await openTrafficCaptureSession({
        projectId,
        canvasId,
        jobId,
        attemptId: nulAtt,
        agentInstanceId: "audit:nul",
        agentRole: "explore",
        captureMode: "mitmproxy_transparent",
        decryptionAuthorized: true,
      }, sql);

      const { token: nulToken } = issueTrafficAuditIngestToken({
        projectId,
        canvasId,
        jobId,
        attemptId: nulAtt,
        agentInstanceId: "audit:nul",
        agentRole: "explore",
      });
      const nulRes = await app.inject({
        method: "POST",
        url: `/internal/traffic-audit/v1/attempts/${nulAtt}/ingest`,
        headers: { authorization: `Bearer ${nulToken}` },
        payload: {
          records: [
            { seq: -1 }, // #2082 单条校验失败，批内的有效记录仍然入库。
            {
              seq: 0,
              agent_instance_id: "audit:nul",
              agent_role: "explore",
              traffic_class: "target",
              protocol: "https",
              capture_status: "complete",
              method: "GET",
              scheme: "https",
              target_host: "nul.lab.internal",
              target_port: 443,
              path_query: "/a\u0000b",
              status_code: 200,
              summary: { ["k\u00001"]: "v\u00001" },
              raw_payload: {
                kind: "https",
                request: { method: "GET", url: "https://nul.lab.internal/a\u0000b", headers: [["X-Raw", "x\u0000y"]], body_base64: "" },
                response: { status_code: 200, headers: [["Content-Type", "text/plain"]], body_base64: "" },
              },
            },
          ],
        },
      });
      assert.equal(nulRes.statusCode, 200, nulRes.payload);
      assert.equal(nulRes.json().ingested, 1);
      assert.equal(nulRes.json().skipped, 1);
      // sidecar 在下一轮即使没有新记录也提交累计丢弃数，响应丢失后重发同一水位。
      const skipped = nulRes.json().skipped;
      for (const delta of [1, 0]) {
        const alert = await app.inject({
          method: "POST",
          url: `/internal/traffic-audit/v1/attempts/${nulAtt}/ingest`,
          headers: { authorization: `Bearer ${nulToken}` },
          payload: {
            records: [], dropped_total: skipped, dropped_delta: skipped, session_status: "incomplete",
            alert_code: "shipper_dropped", alert_message: `scheduler skipped ${skipped} record(s)`,
          },
        });
        assert.equal(alert.statusCode, 200, alert.payload);
        assert.equal(alert.json().dropped_recorded, delta);
      }
      const [session] = await sql`
        SELECT records_captured, records_dropped, status, alert_code, alert_message
        FROM traffic_capture_sessions WHERE attempt_id = ${nulAtt}`;
      assert.equal(Number(session.records_captured), 1);
      assert.equal(Number(session.records_dropped), 1);
      assert.equal(session.status, "incomplete");
      assert.equal(session.alert_code, "shipper_dropped");
      assert.match(session.alert_message, /skipped 1/);

      const [storedRow] = await sql`
        SELECT path_query, summary_json, blob_key
        FROM traffic_evidence_records
        WHERE job_id = ${jobId} AND attempt_id = ${nulAtt} AND seq = 0`;
      assert.equal(storedRow.path_query, "/a\\0b");
      assert.equal((storedRow.summary_json as Record<string, unknown>)["k\\01"], "v\\01");
      const rawBuf = await blobStore.get(String(storedRow.blob_key));
      assert.ok(rawBuf, "expected raw payload blob to exist");
      const rawObj = JSON.parse(rawBuf.toString("utf8")) as {
        request: { url: string; headers: Array<[string, string]> };
      };
      assert.equal(rawObj.request.url, "https://nul.lab.internal/a\u0000b");
      assert.equal(rawObj.request.headers[0]?.[1], "x\u0000y");

      const goneAtt = randomUUID();
      const { token: goneToken } = issueTrafficAuditIngestToken({
        projectId,
        canvasId,
        jobId,
        attemptId: goneAtt,
        agentInstanceId: "audit:gone",
        agentRole: "explore",
      });
      const goneRes = await app.inject({
        method: "POST",
        url: `/internal/traffic-audit/v1/attempts/${goneAtt}/ingest`,
        headers: { authorization: `Bearer ${goneToken}` },
        payload: {
          records: [
            { seq: -1 }, // #2082 单条校验失败，批内的有效记录仍然入库。
            {
              seq: 0,
              traffic_class: "target",
              protocol: "https",
              capture_status: "complete",
              method: "GET",
              scheme: "https",
              target_host: "gone.lab.internal",
              target_port: 443,
              path_query: "/gone",
              status_code: 200,
            },
          ],
        },
      });
      assert.equal(goneRes.statusCode, 410, goneRes.payload);
      assert.equal(goneRes.json().error_code, "TRAFFIC_INGEST_ATTEMPT_GONE");
      assert.doesNotMatch(goneRes.payload, /INSERT INTO|foreign key|23503/i);
    } finally {
      if (closeApp) await closeApp();
      if (endSql) await endSql();
      if (dbCreated) await admin.unsafe(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
      await admin.end({ timeout: 5 });
      await rm(blobDir, { recursive: true, force: true });
    }
  });
}
