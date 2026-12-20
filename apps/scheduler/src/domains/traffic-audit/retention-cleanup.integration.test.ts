import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

const testDatabaseUrl = process.env.TEST_DATABASE_URL?.trim();

if (!testDatabaseUrl) {
  test("traffic audit retention concurrency & default-on policy integration requires TEST_DATABASE_URL (skipped)", {
    skip: "TEST_DATABASE_URL is not set",
  }, () => {});
} else {
  test("concurrent retention purge skips locked restoring rows, preserves shared CAS blobs, and defaults enabled-only project TLS on", async () => {
    const adminUrl = new URL(testDatabaseUrl);
    adminUrl.pathname = "/postgres";
    adminUrl.search = "";
    const admin = (await import("postgres")).default(adminUrl.toString(), { max: 1 });
    const databaseName = `deepsonar_ta_ret_${process.pid}_${Date.now()}_${randomUUID().slice(0, 8)}`;
    const targetUrl = new URL(testDatabaseUrl);
    targetUrl.pathname = `/${databaseName}`;
    targetUrl.search = "";
    const blobDir = await mkdtemp(path.join(tmpdir(), "traffic-audit-retention-"));
    let databaseCreated = false;
    let closeApp: (() => Promise<unknown>) | null = null;
    let endSql: (() => Promise<unknown>) | null = null;

    try {
      await admin.unsafe(`CREATE DATABASE "${databaseName}"`);
      databaseCreated = true;
      process.env.DATABASE_URL = targetUrl.toString();
      process.env.DEEPSONAR_AUTH_REQUIRED = "true";
      process.env.DEEPSONAR_MASTER_KEY = "00".repeat(32);
      process.env.AGENT_MODE = "fake";
      process.env.BLOB_STORE = "fs";
      process.env.BLOB_DIR = blobDir;

      const [fastifyMod, wsMod, dbMod, routesMod, authMod, blobMod, trafficMod] = await Promise.all([
        import("fastify"),
        import("@fastify/websocket"),
        import("../../db.js"),
        import("../../routes.js"),
        import("../../auth.js"),
        import("../../blob-store/index.js"),
        import("./index.js"),
      ]);

      const { default: Fastify } = fastifyMod;
      const { default: websocket } = wsMod;
      const { migrate, sql } = dbMod;
      const { registerRoutes } = routesMod;
      const { generateToken } = authMod;
      const { LocalBlobStore, setTrafficEvidenceBlobStoreForTests, resetTrafficEvidenceBlobStoreForTests } = blobMod;
      const {
        freezeTrafficAuditPolicyForProject,
        ingestTrafficRecord,
        purgeExpiredTrafficEvidence,
        runTrafficAuditRetentionCleanupPass,
      } = trafficMod;

      endSql = () => sql.end({ timeout: 5 });
      await migrate();
      const blobStore = new LocalBlobStore(blobDir);
      setTrafficEvidenceBlobStoreForTests(blobStore);

      const app = Fastify({ logger: false });
      await app.register(websocket);
      registerRoutes(app);
      await app.ready();
      closeApp = async () => {
        resetTrafficEvidenceBlobStoreForTests();
        await app.close();
      };

      const tok = generateToken();
      await sql`
        INSERT INTO api_tokens (name, token_prefix, token_hash, project_id, scopes)
        VALUES ('admin-ret', ${tok.prefix}, ${tok.hash}, NULL, ARRAY['admin'])`;
      const authHeader = `Bearer ${tok.plaintext}`;

      // 1. POST /projects with { traffic_audit: { enabled: true } } defaults allow_tls_decryption to true,
      //    and partial PATCH preserves existing allow_tls_decryption for both default-on and explicitly-disabled projects.
      const createRes = await app.inject({
        method: "POST",
        url: "/projects",
        headers: { authorization: authHeader },
        payload: { name: "Enabled Default TLS Project", traffic_audit: { enabled: true } },
      });
      assert.equal(createRes.statusCode, 201);
      const projectId = String(createRes.json().id);
      const frozen = await freezeTrafficAuditPolicyForProject(projectId, true, sql);
      assert.equal(frozen.enabled, true);
      assert.equal(frozen.allow_tls_decryption, true);

      const patchDefaultOn = await app.inject({
        method: "PATCH",
        url: `/projects/${projectId}/traffic-audit-policy`,
        headers: { authorization: authHeader },
        payload: { retention_days: 14 },
      });
      assert.equal(patchDefaultOn.statusCode, 200);
      assert.equal(patchDefaultOn.json().enabled, true);
      assert.equal(patchDefaultOn.json().allow_tls_decryption, true);

      const createDisabledTls = await app.inject({
        method: "POST",
        url: "/projects",
        headers: { authorization: authHeader },
        payload: { name: "Explicitly Disabled TLS Project", traffic_audit: { enabled: true, allow_tls_decryption: false } },
      });
      assert.equal(createDisabledTls.statusCode, 201);
      const disabledTlsProjectId = String(createDisabledTls.json().id);
      const patchKeepDisabledTls = await app.inject({
        method: "PATCH",
        url: `/projects/${disabledTlsProjectId}/traffic-audit-policy`,
        headers: { authorization: authHeader },
        payload: { retention_days: 14 },
      });
      assert.equal(patchKeepDisabledTls.statusCode, 200);
      assert.equal(patchKeepDisabledTls.json().enabled, true);
      assert.equal(patchKeepDisabledTls.json().allow_tls_decryption, false);

      // 2. Seed Canvas, Job, Attempt and 4 records:
      //    - recRestore: expired, locked by concurrent writer that renews/restores expires_at
      //    - recExpireUnlocked: expired, unlocked, unique blob -> must be expired & blob deleted
      //    - recSharedExpired + recSharedLive: identical payload sharing CAS blob -> expired row marked, blob preserved
      const canvasId = randomUUID();
      const jobId = randomUUID();
      const attemptId = randomUUID();
      await sql`INSERT INTO canvases (id, project_id, title, target_json) VALUES (${canvasId}, ${projectId}, 'Retention Canvas', '{}'::jsonb)`;
      await sql`INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json) VALUES (${jobId}, ${projectId}, ${canvasId}, 'audit', 'running', '{}'::jsonb)`;
      await sql`INSERT INTO job_attempts (id, job_id, attempt_no, status, phase) VALUES (${attemptId}, ${jobId}, 1, 'active', 'agent.ready')`;

      const makeRecord = (seq: number, pathQuery: string, body: string) =>
        ingestTrafficRecord({
          projectId,
          canvasId,
          jobId,
          attemptId,
          seq,
          agentInstanceId: "audit:ret",
          agentRole: "audit",
          trafficClass: "target",
          protocol: "https",
          captureStatus: "complete",
          method: "GET",
          scheme: "https",
          targetHost: "concurrent.lab.internal",
          targetPort: 443,
          pathQuery,
          statusCode: 200,
          rawPayload: {
            kind: "https",
            request: { method: "GET", url: `https://concurrent.lab.internal${pathQuery}` },
            response: { status_code: 200, body_base64: Buffer.from(body).toString("base64") },
          },
        }, { db: sql, blobStore });

      const recRestore = await makeRecord(1, "/restore", "must-survive-concurrent-restore");
      const recExpireUnlocked = await makeRecord(2, "/expire", "unlocked-expired-payload");
      const recSharedExpired = await makeRecord(3, "/shared", "shared-cas-body");
      const recSharedLive = await makeRecord(4, "/shared", "shared-cas-body");

      await sql`
        UPDATE traffic_evidence_records
        SET expires_at = now() - interval '1 hour'
        WHERE id = ANY(${[recRestore.id, recExpireUnlocked.id, recSharedExpired.id]}::uuid[])`;

      const writerSql = (await import("postgres")).default(targetUrl.toString(), { max: 1 });
      try {
        let releaseWriter!: () => void;
        let lockAcquired!: () => void;
        const writerHold = new Promise<void>((resolve) => { releaseWriter = resolve; });
        const writerLocked = new Promise<void>((resolve) => { lockAcquired = resolve; });

        const writerTx = writerSql.begin(async (tx) => {
          await tx`SELECT id FROM traffic_evidence_records WHERE id = ${recRestore.id} FOR UPDATE`;
          lockAcquired();
          await writerHold;
          await tx`
            UPDATE traffic_evidence_records
            SET expires_at = now() + interval '7 days'
            WHERE id = ${recRestore.id}`;
        });

        await writerLocked;
        const concurrentPass = await runTrafficAuditRetentionCleanupPass({
          limit: 1,
          maxBatches: 10,
          purge: (args) => purgeExpiredTrafficEvidence({ ...args, db: sql, blobStore }),
        });
        assert.equal(concurrentPass.expiredCount, 2, "must expire unlocked and shared-expired rows while skipping locked row");
        assert.equal(concurrentPass.blobsDeleted, 1, "must delete only unreferenced expired blob and preserve locked + shared blobs");
        assert.equal(concurrentPass.hasMore, false);

        releaseWriter();
        await writerTx;

        const followUp = await purgeExpiredTrafficEvidence({ db: sql, blobStore });
        assert.deepEqual(followUp, { expiredCount: 0, blobsDeleted: 0 });
      } finally {
        await writerSql.end({ timeout: 5 });
      }

      const restoredRaw = await app.inject({
        method: "GET",
        url: `/traffic-audit/${recRestore.id}/raw`,
        headers: { authorization: authHeader },
      });
      assert.equal(restoredRaw.statusCode, 200, "concurrently restored record must keep its blob intact");
      assert.equal(
        Buffer.from(restoredRaw.json().payload.response.body_base64, "base64").toString("utf8"),
        "must-survive-concurrent-restore",
      );

      const sharedLiveRaw = await app.inject({
        method: "GET",
        url: `/traffic-audit/${recSharedLive.id}/raw`,
        headers: { authorization: authHeader },
      });
      assert.equal(sharedLiveRaw.statusCode, 200, "live sibling sharing the same CAS blob must remain readable");

      const unlockedExpiredRaw = await app.inject({
        method: "GET",
        url: `/traffic-audit/${recExpireUnlocked.id}/raw`,
        headers: { authorization: authHeader },
      });
      assert.equal(unlockedExpiredRaw.statusCode, 410);
      assert.equal(unlockedExpiredRaw.json().visibility, "expired");
    } finally {
      if (closeApp) await closeApp();
      if (endSql) await endSql();
      if (databaseCreated) {
        await admin.unsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
      }
      await admin.end({ timeout: 5 });
      await rm(blobDir, { recursive: true, force: true });
    }
  });
}
