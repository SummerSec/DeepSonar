import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { access, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const testDatabaseUrl = process.env.TEST_DATABASE_URL?.trim();

if (!testDatabaseUrl) {
  test("#1484 traffic audit integration requires TEST_DATABASE_URL (skipped)", {
    skip: "TEST_DATABASE_URL is not set",
  }, () => {});
} else {
  test("#1484 end-to-end: capture attribution, concurrency/retry, 3 entry points, project isolation, revocation, retention & credential firewall", async () => {
    const adminUrl = new URL(testDatabaseUrl);
    adminUrl.pathname = "/postgres";
    adminUrl.search = "";
    const admin = (await import("postgres")).default(adminUrl.toString(), { max: 1 });
    const databaseName = `deepsonar_traffic_${process.pid}_${Date.now()}_${randomUUID().slice(0, 8)}`;
    const targetUrl = new URL(testDatabaseUrl);
    targetUrl.pathname = `/${databaseName}`;
    targetUrl.search = "";
    const blobDir = await mkdtemp(path.join(tmpdir(), "traffic-audit-blob-"));
    let databaseCreated = false;
    let closeApp: (() => Promise<unknown>) | null = null;
    let endSql: (() => Promise<unknown>) | null = null;

    // Isolated local target HTTP server on 127.0.0.1
    const targetServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, path: req.url, body: Buffer.concat(chunks).toString("utf8") }));
      });
    });
    await new Promise<void>((resolve) => targetServer.listen(0, "127.0.0.1", resolve));
    const targetPort = (targetServer.address() as net.AddressInfo).port;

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
        observeHttpExchange,
        openTrafficCaptureSession,
        purgeExpiredTrafficEvidence,
        recordTrafficCaptureAlert,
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

      const projectA = randomUUID();
      const projectB = randomUUID();
      const canvasA1 = randomUUID();
      const canvasA2 = randomUUID();
      const canvasB1 = randomUUID();
      const jobA1 = randomUUID();
      const jobA2 = randomUUID();
      const jobA2Canvas2 = randomUUID();
      const jobB1 = randomUUID();
      const attA1_1 = randomUUID();
      const attA1_2 = randomUUID(); // retry attempt of jobA1
      const attA2_1 = randomUUID(); // concurrent job in same canvasA1
      const attA2C2 = randomUUID(); // second task in projectA
      const attB1 = randomUUID();

      await sql`INSERT INTO projects (id, name) VALUES (${projectA}, 'Project A'), (${projectB}, 'Project B')`;
      await sql`
        INSERT INTO canvases (id, project_id, title, target_json) VALUES
          (${canvasA1}, ${projectA}, 'Task A1', ${sql.json({ network_policy: { allow_egress: true } })}),
          (${canvasA2}, ${projectA}, 'Task A2', ${sql.json({ network_policy: { allow_egress: true } })}),
          (${canvasB1}, ${projectB}, 'Task B1', ${sql.json({ network_policy: { allow_egress: true } })})`;

      const frozenSnapA1 = { name: "audit", role_kind: "role", network_policy: { allow_egress: true }, marker: "immutable-v1" };
      await sql`
        INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json) VALUES
          (${jobA1}, ${projectA}, ${canvasA1}, 'audit', 'running', ${sql.json(frozenSnapA1)}),
          (${jobA2}, ${projectA}, ${canvasA1}, 'verify', 'running', ${sql.json({ name: "verify", role_kind: "role", network_policy: { allow_egress: true } })}),
          (${jobA2Canvas2}, ${projectA}, ${canvasA2}, 'audit', 'running', ${sql.json({ name: "audit", role_kind: "role", network_policy: { allow_egress: true } })}),
          (${jobB1}, ${projectB}, ${canvasB1}, 'audit', 'running', ${sql.json({ name: "audit", role_kind: "role", network_policy: { allow_egress: true } })})`;
      await sql`
        INSERT INTO job_attempts (id, job_id, attempt_no, status, phase) VALUES
          (${attA1_1}, ${jobA1}, 1, 'failed', 'terminal'),
          (${attA1_2}, ${jobA1}, 2, 'active', 'agent.ready'),
          (${attA2_1}, ${jobA2}, 1, 'active', 'agent.ready'),
          (${attA2C2}, ${jobA2Canvas2}, 1, 'active', 'agent.ready'),
          (${attB1}, ${jobB1}, 1, 'active', 'agent.ready')`;

      const createToken = async (name: string, scopes: string[], projectId: string | null) => {
        const tok = generateToken();
        const [row] = await sql`
          INSERT INTO api_tokens (name, token_prefix, token_hash, project_id, scopes)
          VALUES (${name}, ${tok.prefix}, ${tok.hash}, ${projectId}, ${scopes})
          RETURNING id`;
        return { id: String(row.id), header: `Bearer ${tok.plaintext}` };
      };

      const adminTok = await createToken("admin-tok", ["admin"], null);
      const tokenA = await createToken("proj-a-reader", ["projects:read", "projects:write", "tasks:read"], projectA);
      const tokenB = await createToken("proj-b-reader", ["projects:read", "tasks:read"], projectB);

      // 1. Default-on boundary & creation-time override semantics (#1484 / #1567):
      // 1a. Pre-existing project without policy row defaults enabled+TLS when allowEgress=true,
      // and still stays off when allowEgress=false.
      const legacyDefaultGet = await app.inject({
        method: "GET",
        url: `/projects/${projectA}/traffic-audit-policy`,
        headers: { authorization: tokenA.header },
      });
      assert.equal(legacyDefaultGet.statusCode, 200);
      assert.equal(legacyDefaultGet.json().enabled, true);
      assert.equal(legacyDefaultGet.json().allow_tls_decryption, true);
      const legacyFrozenEgress = await freezeTrafficAuditPolicyForProject(projectA, true, sql);
      assert.equal(legacyFrozenEgress.enabled, true);
      assert.equal(legacyFrozenEgress.allow_tls_decryption, true);
      const legacyFrozenNoEgress = await freezeTrafficAuditPolicyForProject(projectA, false, sql);
      assert.equal(legacyFrozenNoEgress.enabled, false);
      assert.equal(legacyFrozenNoEgress.allow_tls_decryption, false);

      // 1b. New project created via POST /projects without traffic_audit uses platform default enabled+TLS
      // (no redundant policy row) and records omitted_default_enabled in project.create audit.
      const plainCreate = await app.inject({
        method: "POST",
        url: "/projects",
        headers: { authorization: adminTok.header },
        payload: { name: "Plain New Project" },
      });
      assert.equal(plainCreate.statusCode, 201);
      const plainProjectId = String(plainCreate.json().id);
      const plainPolicyRows = await sql`SELECT project_id FROM project_traffic_audit_policies WHERE project_id = ${plainProjectId}`;
      assert.equal(plainPolicyRows.length, 0);
      const plainAudits = await sql`
        SELECT action, after_json FROM audit_logs
        WHERE project_id = ${plainProjectId} AND action IN ('project.create', 'traffic_audit.policy.update')`;
      assert.equal(plainAudits.length, 1);
      assert.equal(plainAudits[0].action, "project.create");
      const plainCreateAfter = plainAudits[0].after_json as {
        traffic_audit_policy_provided?: boolean;
        traffic_audit_basis?: string;
        traffic_audit?: { enabled?: boolean; allow_tls_decryption?: boolean };
      };
      assert.equal(plainCreateAfter.traffic_audit_policy_provided, false);
      assert.equal(plainCreateAfter.traffic_audit_basis, "omitted_default_enabled");
      assert.deepEqual(plainCreateAfter.traffic_audit, { enabled: true, allow_tls_decryption: true });
      const plainFrozen = await freezeTrafficAuditPolicyForProject(plainProjectId, true, sql);
      assert.equal(plainFrozen.enabled, true);
      assert.equal(plainFrozen.allow_tls_decryption, true);
      const plainFrozenNoEgress = await freezeTrafficAuditPolicyForProject(plainProjectId, false, sql);
      assert.equal(plainFrozenNoEgress.enabled, false);
      assert.equal(plainFrozenNoEgress.allow_tls_decryption, false);

      // 1c. Invalid creation payload (allow_tls_decryption=true without enabled=true, or caller-invented policy_source)
      // fails closed with 400.
      const invalidCreate = await app.inject({
        method: "POST",
        url: "/projects",
        headers: { authorization: adminTok.header },
        payload: { name: "Invalid Auth Project", traffic_audit: { enabled: false, allow_tls_decryption: true } },
      });
      assert.equal(invalidCreate.statusCode, 400);
      const unknownFieldCreate = await app.inject({
        method: "POST",
        url: "/projects",
        headers: { authorization: adminTok.header },
        payload: { name: "Spoofed Source Project", traffic_audit: { enabled: true, policy_source: "explicit" } },
      });
      assert.equal(unknownFieldCreate.statusCode, 400);

      // 1c-2. Capture-only without TLS decryption + explicit deny both record server-observed caller_supplied_on_project_create.
      const captureOnlyCreate = await app.inject({
        method: "POST",
        url: "/projects",
        headers: { authorization: adminTok.header },
        payload: { name: "Capture Only Project", traffic_audit: { enabled: true, allow_tls_decryption: false } },
      });
      assert.equal(captureOnlyCreate.statusCode, 201);
      const captureOnlyProjectId = String(captureOnlyCreate.json().id);
      const captureOnlyFrozenWithEgress = await freezeTrafficAuditPolicyForProject(captureOnlyProjectId, true, sql);
      assert.equal(captureOnlyFrozenWithEgress.enabled, true);
      assert.equal(captureOnlyFrozenWithEgress.allow_tls_decryption, false);
      const captureOnlyFrozenNoEgress = await freezeTrafficAuditPolicyForProject(captureOnlyProjectId, false, sql);
      assert.equal(captureOnlyFrozenNoEgress.enabled, false);
      assert.equal(captureOnlyFrozenNoEgress.allow_tls_decryption, false);
      const captureOnlyAudits = await sql`
        SELECT action, after_json FROM audit_logs
        WHERE project_id = ${captureOnlyProjectId} AND action IN ('project.create', 'traffic_audit.policy.update')
        ORDER BY action ASC`;
      assert.equal(captureOnlyAudits.length, 2);
      assert.equal((captureOnlyAudits[0].after_json as { traffic_audit_policy_provided?: boolean }).traffic_audit_policy_provided, true);
      assert.equal((captureOnlyAudits[0].after_json as { traffic_audit_basis?: string }).traffic_audit_basis, "caller_supplied_on_project_create");
      assert.equal((captureOnlyAudits[1].after_json as { policy_basis?: string }).policy_basis, "caller_supplied_on_project_create");

      const explicitDenyCreate = await app.inject({
        method: "POST",
        url: "/projects",
        headers: { authorization: adminTok.header },
        payload: { name: "Explicit Deny Project", traffic_audit: { enabled: false, allow_tls_decryption: false } },
      });
      assert.equal(explicitDenyCreate.statusCode, 201);
      const explicitDenyProjectId = String(explicitDenyCreate.json().id);
      const explicitDenyFrozen = await freezeTrafficAuditPolicyForProject(explicitDenyProjectId, true, sql);
      assert.equal(explicitDenyFrozen.enabled, false);
      assert.equal(explicitDenyFrozen.allow_tls_decryption, false);

      // 1c-3. Passing traffic_audit: { enabled: true } without allow_tls_decryption defaults TLS decryption to true.
      const enabledOnlyCreate = await app.inject({
        method: "POST",
        url: "/projects",
        headers: { authorization: adminTok.header },
        payload: { name: "Enabled Default TLS Project", traffic_audit: { enabled: true } },
      });
      assert.equal(enabledOnlyCreate.statusCode, 201);
      const enabledOnlyProjectId = String(enabledOnlyCreate.json().id);
      const enabledOnlyFrozen = await freezeTrafficAuditPolicyForProject(enabledOnlyProjectId, true, sql);
      assert.equal(enabledOnlyFrozen.enabled, true);
      assert.equal(enabledOnlyFrozen.allow_tls_decryption, true);

      // 1d. New project created with traffic_audit capture + TLS decryption writes policy + audit_logs atomically,
      // enables capture/TLS only when allowEgress=true, and revokes cleanly via PATCH.
      const authCreate = await app.inject({
        method: "POST",
        url: "/projects",
        headers: { authorization: adminTok.header },
        payload: {
          name: "Authorized New Project",
          traffic_audit: { enabled: true, allow_tls_decryption: true },
        },
      });
      assert.equal(authCreate.statusCode, 201);
      const authProjectId = String(authCreate.json().id);
      const authPolicyGet = await app.inject({
        method: "GET",
        url: `/projects/${authProjectId}/traffic-audit-policy`,
        headers: { authorization: adminTok.header },
      });
      assert.equal(authPolicyGet.statusCode, 200);
      assert.equal(authPolicyGet.json().enabled, true);
      assert.equal(authPolicyGet.json().allow_tls_decryption, true);
      const authAudits = await sql`
        SELECT action, after_json FROM audit_logs
        WHERE project_id = ${authProjectId} AND action = 'traffic_audit.policy.update'`;
      assert.equal(authAudits.length, 1);
      assert.equal((authAudits[0].after_json as { policy_basis?: string }).policy_basis, "caller_supplied_on_project_create");
      const authFrozenWithEgress = await freezeTrafficAuditPolicyForProject(authProjectId, true, sql);
      assert.equal(authFrozenWithEgress.enabled, true);
      assert.equal(authFrozenWithEgress.allow_tls_decryption, true);
      const authFrozenWithoutEgress = await freezeTrafficAuditPolicyForProject(authProjectId, false, sql);
      assert.equal(authFrozenWithoutEgress.enabled, false);
      assert.equal(authFrozenWithoutEgress.allow_tls_decryption, false);

      // Revoking TLS decryption keeps metadata_only; revoking enabled synchronously disables decryption.
      const authRevokeTls = await app.inject({
        method: "PATCH",
        url: `/projects/${authProjectId}/traffic-audit-policy`,
        headers: { authorization: adminTok.header },
        payload: { allow_tls_decryption: false },
      });
      assert.equal(authRevokeTls.statusCode, 200);
      assert.equal(authRevokeTls.json().enabled, true);
      assert.equal(authRevokeTls.json().allow_tls_decryption, false);
      const authRevokeAll = await app.inject({
        method: "PATCH",
        url: `/projects/${authProjectId}/traffic-audit-policy`,
        headers: { authorization: adminTok.header },
        payload: { enabled: false },
      });
      assert.equal(authRevokeAll.statusCode, 200);
      assert.equal(authRevokeAll.json().enabled, false);
      assert.equal(authRevokeAll.json().allow_tls_decryption, false);
      const revokedFrozen = await freezeTrafficAuditPolicyForProject(authProjectId, true, sql);
      assert.equal(revokedFrozen.enabled, false);
      assert.equal(revokedFrozen.allow_tls_decryption, false);

      // 1e. Existing project explicit policy update: registering scope without allow_tls_decryption keeps decryption off; audit logged.
      const policyPatch1 = await app.inject({
        method: "PATCH",
        url: `/projects/${projectA}/traffic-audit-policy`,
        headers: { authorization: tokenA.header },
        payload: {
          enabled: true,
          authorized_scope: { environment_label: "lab-isolated", targets: ["127.0.0.1"] },
          retention_days: 7,
          max_bytes_per_attempt: 4096,
        },
      });
      assert.equal(policyPatch1.statusCode, 200);
      assert.equal(policyPatch1.json().enabled, true);
      assert.equal(policyPatch1.json().allow_tls_decryption, false);

      // Explicit TLS decryption consent
      const policyPatch2 = await app.inject({
        method: "PATCH",
        url: `/projects/${projectA}/traffic-audit-policy`,
        headers: { authorization: tokenA.header },
        payload: { allow_tls_decryption: true },
      });
      assert.equal(policyPatch2.statusCode, 200);
      assert.equal(policyPatch2.json().enabled, true);
      assert.equal(policyPatch2.json().allow_tls_decryption, true);

      // 2. Real isolated HTTP traffic + concurrent Jobs + multi-Agent + retry + unknown attribution + platform cred firewall
      const liveObs = await observeHttpExchange({
        url: `http://127.0.0.1:${targetPort}/target-alpha`,
        method: "POST",
        headers: { Authorization: "Bearer target-original-secret" },
        body: "target-raw-body-alpha",
      });
      const platformJobSecret = "ds_job_ephemeral_secret_do_not_leak_999";

      const recA1Main = await ingestTrafficRecord({
        projectId: projectA, canvasId: canvasA1, jobId: jobA1, attemptId: attA1_1, seq: 1,
        agentInstanceId: "hub-agent-1", agentRole: "hub",
        ...liveObs.event,
      }, { db: sql, blobStore });

      // Subagent in same Job + Attempt (distinct agent_instance_id) + unknown attribution record (no guessing!)
      const recA1Sub = await ingestTrafficRecord({
        projectId: projectA, canvasId: canvasA1, jobId: jobA1, attemptId: attA1_1, seq: 2,
        agentInstanceId: "subagent-worker-2", agentRole: "subagent",
        trafficClass: "target", protocol: "https", captureStatus: "complete",
        method: "GET", scheme: "https", targetHost: "api.target.local", targetPort: 443, pathQuery: "/sub", statusCode: 200,
        pathEvidence: { target_host: "api.target.local", target_port: 443, via_upstream_proxy: true, target_ip_verified: false, observed_proxy_entry: "127.0.0.1:8888" },
        rawPayload: { kind: "https", request: { method: "GET", url: "https://api.target.local/sub" }, response: { status_code: 200, body_base64: Buffer.from("sub-ok").toString("base64") } },
      }, { db: sql, blobStore });

      const recA1Unknown = await ingestTrafficRecord({
        projectId: projectA, canvasId: canvasA1, jobId: jobA1, attemptId: attA1_1, seq: 3,
        agentInstanceId: null, agentRole: "unknown",
        trafficClass: "model_gateway", protocol: "http", captureStatus: "complete",
        method: "POST", scheme: "http", targetHost: "deepsonar-gateway-proxy", targetPort: 8080,
        pathQuery: `/gateway/v1/messages?token=${platformJobSecret}`, statusCode: 200,
        rawPayload: {
          kind: "http",
          request: {
            method: "POST",
            url: `http://deepsonar-gateway-proxy:8080/gateway/v1/messages?token=${platformJobSecret}`,
            headers: [["Authorization", `Bearer ${platformJobSecret}`]],
            body_base64: Buffer.from(`secret=${platformJobSecret}`).toString("base64"),
          },
          response: { status_code: 200, body_base64: Buffer.from("resp").toString("base64") },
        },
      }, { db: sql, blobStore });

      // Retry Attempt (attempt_no=2) on jobA1 must NOT overwrite attempt_no=1 history
      const recA1Retry = await ingestTrafficRecord({
        projectId: projectA, canvasId: canvasA1, jobId: jobA1, attemptId: attA1_2, seq: 1,
        agentInstanceId: "hub-agent-1", agentRole: "hub",
        trafficClass: "target", protocol: "https", captureStatus: "complete",
        method: "GET", scheme: "https", targetHost: "retry.target.local", targetPort: 443, pathQuery: "/retry", statusCode: 200,
      }, { db: sql, blobStore });

      // Concurrent Job (jobA2) in same task canvasA1 + second task (canvasA2) in projectA + Project B record
      const recA2Concurrent = await ingestTrafficRecord({
        projectId: projectA, canvasId: canvasA1, jobId: jobA2, attemptId: attA2_1, seq: 1,
        agentInstanceId: "verify-agent-1", agentRole: "verify",
        trafficClass: "target", protocol: "https", captureStatus: "complete",
        method: "GET", scheme: "https", targetHost: "concurrent.target.local", targetPort: 443, pathQuery: "/c", statusCode: 200,
      }, { db: sql, blobStore });

      const recA2OtherTask = await ingestTrafficRecord({
        projectId: projectA, canvasId: canvasA2, jobId: jobA2Canvas2, attemptId: attA2C2, seq: 1,
        agentInstanceId: "task2-agent", agentRole: "audit",
        trafficClass: "target", protocol: "https", captureStatus: "complete",
        method: "GET", scheme: "https", targetHost: "task2.target.local", targetPort: 443, pathQuery: "/t2", statusCode: 200,
      }, { db: sql, blobStore });

      const recProjectB = await ingestTrafficRecord({
        projectId: projectB, canvasId: canvasB1, jobId: jobB1, attemptId: attB1, seq: 1,
        agentInstanceId: "proj-b-agent", agentRole: "audit",
        trafficClass: "target", protocol: "https", captureStatus: "complete",
        method: "GET", scheme: "https", targetHost: "secret-project-b.internal", targetPort: 443, pathQuery: "/b", statusCode: 200,
        rawPayload: { kind: "https", request: { method: "GET", url: "https://secret-project-b.internal/b" }, response: { status_code: 200, body_base64: Buffer.from("project-b-raw").toString("base64") } },
      }, { db: sql, blobStore });

      // Quota exhaustion test: oversized payload on attA1_2 -> truncated + storage_full session status
      const recQuotaHit = await ingestTrafficRecord({
        projectId: projectA, canvasId: canvasA1, jobId: jobA1, attemptId: attA1_2, seq: 2,
        agentInstanceId: "hub-agent-1", agentRole: "hub",
        trafficClass: "target", protocol: "http", captureStatus: "complete",
        method: "POST", scheme: "http", targetHost: "large.target.local", targetPort: 80, pathQuery: "/big", statusCode: 200,
        rawPayload: { kind: "http", response: { status_code: 200, body_base64: Buffer.alloc(6000, 65).toString("base64") } },
      }, { db: sql, blobStore });
      assert.equal(recQuotaHit.capture_status, "truncated");
      assert.equal(recQuotaHit.visibility_reason, "attempt_storage_quota_exceeded");

      // Verify existing Job frozen snapshot was NOT mutated!
      const [jobSnapRow] = await sql`SELECT agent_snapshot_json FROM jobs WHERE id = ${jobA1}`;
      assert.deepEqual(jobSnapRow.agent_snapshot_json, frozenSnapA1);

      // 3. Task, Project, and Global perspectives open the EXACT SAME canonical Evidence ID
      const taskRes = await app.inject({ method: "GET", url: `/canvases/${canvasA1}/traffic`, headers: { authorization: tokenA.header } });
      assert.equal(taskRes.statusCode, 200);
      const taskBody = taskRes.json();
      assert.equal(taskBody.total, 6); // 3 from attA1_1 + 2 from attA1_2 + 1 from jobA2
      assert.equal(taskBody.capture_state, "incomplete"); // quota exceeded on attA1_2 -> never silently complete!
      assert.ok(taskBody.items.some((i: { id: string }) => i.id === recA1Main.id));
      assert.ok(taskBody.items.some((i: { id: string }) => i.id === recA1Retry.id));
      assert.ok(taskBody.items.some((i: { id: string }) => i.id === recA2Concurrent.id));
      assert.ok(!taskBody.items.some((i: { id: string }) => i.id === recA2OtherTask.id));

      // Filter by single Agent & by unknown attribution
      const subOnly = await app.inject({
        method: "GET",
        url: `/canvases/${canvasA1}/traffic?agent_instance_id=subagent-worker-2`,
        headers: { authorization: tokenA.header },
      });
      assert.equal(subOnly.json().total, 1);
      assert.equal(subOnly.json().items[0].id, recA1Sub.id);
      assert.equal(subOnly.json().items[0].observed_target_ip, "unknown");

      const unknownAgent = await app.inject({
        method: "GET",
        url: `/canvases/${canvasA1}/traffic?agent_instance_id=__unknown__`,
        headers: { authorization: tokenA.header },
      });
      assert.equal(unknownAgent.json().total, 1);
      assert.equal(unknownAgent.json().items[0].id, recA1Unknown.id);
      assert.equal(unknownAgent.json().items[0].attribution_status, "unknown");

      // Project perspective aggregates canvasA1 + canvasA2, never mixes projectB
      const projARes = await app.inject({ method: "GET", url: `/projects/${projectA}/traffic`, headers: { authorization: tokenA.header } });
      assert.equal(projARes.statusCode, 200);
      assert.equal(projARes.json().total, 7);
      assert.ok(projARes.json().items.some((i: { id: string }) => i.id === recA1Main.id));
      assert.ok(projARes.json().items.some((i: { id: string }) => i.id === recA2OtherTask.id));
      assert.ok(!projARes.json().items.some((i: { id: string }) => i.id === recProjectB.id));

      // Global perspective enforces project boundaries on list, search, AND total count
      const globalA = await app.inject({ method: "GET", url: `/traffic-audit`, headers: { authorization: tokenA.header } });
      assert.equal(globalA.statusCode, 200);
      assert.equal(globalA.json().total, 7);
      assert.ok(globalA.json().items.some((i: { id: string }) => i.id === recA1Main.id));

      const globalSearchBFromA = await app.inject({
        method: "GET",
        url: `/traffic-audit?q=secret-project-b`,
        headers: { authorization: tokenA.header },
      });
      assert.equal(globalSearchBFromA.statusCode, 200);
      assert.equal(globalSearchBFromA.json().total, 0);

      // Burp-aligned search across request body + regex + negative search + method/status/in_scope + invalid regex 400
      const burpBodyRegex = await app.inject({
        method: "GET",
        url: `/traffic-audit?q=${encodeURIComponent("target-raw-body-[a-z]+")}&regex=true&search_in=req_body&methods=POST&status_classes=2xx&in_scope_only=true&has_params=true`,
        headers: { authorization: tokenA.header },
      });
      assert.equal(burpBodyRegex.statusCode, 200);
      assert.equal(burpBodyRegex.json().total, 1);
      assert.equal(burpBodyRegex.json().items[0].id, recA1Main.id);
      assert.deepEqual(burpBodyRegex.json().items[0].matched_in, ["req_body"]);

      const burpNegative = await app.inject({
        method: "GET",
        url: `/traffic-audit?q=target-raw-body-alpha&negative_search=true&search_in=req_body`,
        headers: { authorization: tokenA.header },
      });
      assert.equal(burpNegative.statusCode, 200);
      assert.ok(!burpNegative.json().items.some((i: { id: string }) => i.id === recA1Main.id));

      // Cross-project body search must NEVER match Project B's raw body!
      const crossProjectBodySearch = await app.inject({
        method: "GET",
        url: `/traffic-audit?q=project-b-raw&search_in=resp_body`,
        headers: { authorization: tokenA.header },
      });
      assert.equal(crossProjectBodySearch.statusCode, 200);
      assert.equal(crossProjectBodySearch.json().total, 0);

      const badRegex = await app.inject({
        method: "GET",
        url: `/traffic-audit?q=${encodeURIComponent("[bad-regex")}&regex=true`,
        headers: { authorization: tokenA.header },
      });
      assert.equal(badRegex.statusCode, 400);
      assert.equal(badRegex.json().error_code, "INVALID_REGEX");

      // Multi-select target_ips (including __unknown__ for proxy-chained) + scoped facets isolation
      const multiTargetIps = await app.inject({
        method: "GET",
        url: `/traffic-audit?target_ips=127.0.0.1,__unknown__`,
        headers: { authorization: tokenA.header },
      });
      assert.equal(multiTargetIps.statusCode, 200);
      assert.ok(multiTargetIps.json().items.some((i: { id: string }) => i.id === recA1Main.id));
      assert.ok(multiTargetIps.json().items.some((i: { id: string }) => i.id === recA1Sub.id));
      assert.ok(!multiTargetIps.json().items.some((i: { id: string }) => i.id === recProjectB.id));
      assert.ok(Array.isArray(multiTargetIps.json().facets.target_ips));
      assert.ok(multiTargetIps.json().facets.target_ips.includes("127.0.0.1"));
      assert.ok(multiTargetIps.json().facets.target_ips.includes("__unknown__"));
      assert.ok(!multiTargetIps.json().facets.target_hosts.includes("secret-project-b.internal"));

      // Cross-project direct links & raw downloads MUST fail with 403
      for (const forbiddenUrl of [
        `/projects/${projectB}/traffic`,
        `/traffic-audit?project_id=${projectB}`,
        `/traffic-audit/${recProjectB.id}`,
        `/traffic-audit/${recProjectB.id}/raw`,
      ]) {
        const res = await app.inject({ method: "GET", url: forbiddenUrl, headers: { authorization: tokenA.header } });
        assert.equal(res.statusCode, 403, `expected 403 for ${forbiddenUrl}`);
      }

      // Authorized reader sees unredacted target raw payload
      const rawA1 = await app.inject({ method: "GET", url: `/traffic-audit/${recA1Main.id}/raw`, headers: { authorization: tokenA.header } });
      assert.equal(rawA1.statusCode, 200);
      assert.deepEqual(rawA1.json().payload.request.headers, [["Authorization", "Bearer target-original-secret"]]);
      assert.equal(Buffer.from(rawA1.json().payload.request.body_base64, "base64").toString("utf8"), "target-raw-body-alpha");

      // Platform gateway record keeps the captured bytes. Traffic evidence is not redacted.
      const rawGw = await app.inject({ method: "GET", url: `/traffic-audit/${recA1Unknown.id}/raw`, headers: { authorization: tokenA.header } });
      assert.equal(rawGw.statusCode, 200);
      assert.ok(rawGw.payload.includes(platformJobSecret));
      assert.equal(Buffer.from(rawGw.json().payload.request.body_base64, "base64").toString("utf8"), `secret=${platformJobSecret}`);

      // 4. Token revocation immediately blocks subsequent re-reads!
      await sql`UPDATE api_tokens SET revoked_at = now() WHERE id = ${tokenB.id}`;
      const revokedRead = await app.inject({
        method: "GET",
        url: `/traffic-audit/${recProjectB.id}/raw`,
        headers: { authorization: tokenB.header },
      });
      assert.equal(revokedRead.statusCode, 401);

      // 5. Explicit authorized deletion removes blob, marks deleted tombstone, writes audit_logs
      const delRes = await app.inject({
        method: "DELETE",
        url: `/traffic-audit/${recA1Sub.id}`,
        headers: { authorization: tokenA.header },
        payload: { reason: "compliance_erasure_request" },
      });
      assert.equal(delRes.statusCode, 200);
      assert.equal(delRes.json().blob_deleted, true);

      const deletedRaw = await app.inject({
        method: "GET",
        url: `/traffic-audit/${recA1Sub.id}/raw`,
        headers: { authorization: tokenA.header },
      });
      assert.equal(deletedRaw.statusCode, 410);
      assert.equal(deletedRaw.json().visibility, "deleted");

      const [delAudit] = await sql`
        SELECT action, resource_id FROM audit_logs
        WHERE action = 'traffic_audit.evidence.delete' AND resource_id = ${recA1Sub.id}`;
      assert.ok(delAudit, "deletion must record durable audit_logs entry");

      // 6. Retention expiry purge deletes blob & blocks subsequent raw reads
      await sql`UPDATE traffic_evidence_records SET expires_at = now() - interval '1 hour' WHERE id = ${recA1Main.id}`;
      const purge = await purgeExpiredTrafficEvidence({ db: sql, blobStore });
      assert.equal(purge.expiredCount, 1);
      assert.equal(purge.blobsDeleted, 1);

      const expiredRaw = await app.inject({
        method: "GET",
        url: `/traffic-audit/${recA1Main.id}/raw`,
        headers: { authorization: tokenA.header },
      });
      assert.equal(expiredRaw.statusCode, 410);
      assert.equal(expiredRaw.json().visibility, "expired");

      // 7. Capture session restart alert + not_attached distinction
      await openTrafficCaptureSession({
        projectId: projectB, canvasId: canvasB1, jobId: jobB1, attemptId: attB1,
        captureMode: "mitmproxy_transparent", decryptionAuthorized: true,
      }, sql);
      const alerted = await recordTrafficCaptureAlert({
        jobId: jobB1, attemptId: attB1, status: "restarted",
        alertCode: "mitmproxy_restarted", alertMessage: "mitmdump restarted mid-attempt", recordsDroppedDelta: 2,
      }, sql);
      assert.equal(alerted?.status, "restarted");
      const projBAdmin = await app.inject({ method: "GET", url: `/projects/${projectB}/traffic`, headers: { authorization: adminTok.header } });
      assert.equal(projBAdmin.json().capture_state, "incomplete");

      // 8. Phase 2 (#1546): Sidecar-to-Scheduler /internal/traffic-audit/v1 attach + batch ingest + DNS + token revocation
      const { closeTrafficAuditAttempt } = await import("./capture-ingest.js");
      const { issueTrafficAuditIngestToken } = await import("./ingest-auth.js");
      const phase2Att = randomUUID();
      await sql`
        UPDATE job_attempts SET status = 'succeeded', phase = 'terminal'
        WHERE id = ${attA1_2}`;
      await sql`
        INSERT INTO job_attempts (id, job_id, attempt_no, status, phase)
        VALUES (${phase2Att}, ${jobA1}, 99, 'active', 'agent.ready')`;
      await openTrafficCaptureSession({
        projectId: projectA, canvasId: canvasA1, jobId: jobA1, attemptId: phase2Att,
        agentInstanceId: "audit:phase2", agentRole: "audit",
        captureMode: "mitmproxy_transparent", decryptionAuthorized: true,
      }, sql);
      const { token: phase2Token } = issueTrafficAuditIngestToken({
        projectId: projectA, canvasId: canvasA1, jobId: jobA1, attemptId: phase2Att,
        agentInstanceId: "audit:phase2", agentRole: "audit", maxBytes: 1024 * 1024,
      });

      const unauthAttach = await app.inject({
        method: "POST",
        url: `/internal/traffic-audit/v1/attempts/${phase2Att}/attach`,
        headers: { authorization: "Bearer ds_ta_invalid" },
        payload: { sidecar_id: "sbx-phase2" },
      });
      assert.equal(unauthAttach.statusCode, 401);

      const attachRes = await app.inject({
        method: "POST",
        url: `/internal/traffic-audit/v1/attempts/${phase2Att}/attach`,
        headers: { authorization: `Bearer ${phase2Token}` },
        payload: { sidecar_id: "sbx-phase2", capture_mode: "mitmproxy_transparent" },
      });
      assert.equal(attachRes.statusCode, 200);
      assert.equal(attachRes.json().attached, true);

      const ingestRes = await app.inject({
        method: "POST",
        url: `/internal/traffic-audit/v1/attempts/${phase2Att}/ingest`,
        headers: { authorization: `Bearer ${phase2Token}` },
        payload: {
          records: [
            {
              seq: 0,
              traffic_class: "dns",
              protocol: "dns_udp",
              capture_status: "complete",
              target_host: "phase2.target.local",
              target_port: 53,
              dns_evidence: {
                query_name: "phase2.target.local",
                query_type: "A",
                resolver: "1.1.1.1:53",
                transport: "udp",
                rcode: "NOERROR",
                answers: ["198.51.100.42"],
                encrypted: false,
                error: null,
              },
              raw_payload: {
                kind: "dns",
                dns: {
                  query_name: "phase2.target.local",
                  query_type: "A",
                  resolver: "1.1.1.1:53",
                  transport: "udp",
                  rcode: "NOERROR",
                  answers: ["198.51.100.42"],
                  encrypted: false,
                  error: null,
                },
              },
            },
          ],
          dropped_delta: 1,
          alert_code: "shipper_dropped",
          alert_message: "simulated queue overflow",
          session_status: "incomplete",
        },
      });
      assert.equal(ingestRes.statusCode, 200);
      assert.equal(ingestRes.json().ingested, 1);
      assert.equal(ingestRes.json().dropped_recorded, 1);

      // Query through task entry using project A admin token
      const phase2TaskList = await app.inject({
        method: "GET",
        url: `/canvases/${canvasA1}/traffic?attempt_id=${phase2Att}&history_tab=dns`,
        headers: { authorization: tokenA.header },
      });
      assert.equal(phase2TaskList.statusCode, 200);
      assert.equal(phase2TaskList.json().total, 1);
      assert.equal(phase2TaskList.json().items[0].protocol, "dns_udp");
      assert.equal(phase2TaskList.json().items[0].dns_evidence.query_name, "phase2.target.local");

      // Ingest payload over Fastify's 1 MiB default bodyLimit succeeds without 413
      const largeBodyB64 = Buffer.alloc(900 * 1024, "x").toString("base64");
      const largeIngestRes = await app.inject({
        method: "POST",
        url: `/internal/traffic-audit/v1/attempts/${phase2Att}/ingest`,
        headers: { authorization: `Bearer ${phase2Token}` },
        payload: {
          records: [
            {
              seq: 1,
              traffic_class: "target",
              protocol: "https",
              capture_status: "complete",
              method: "GET",
              scheme: "https",
              target_host: "large.target.local",
              target_port: 443,
              path_query: "/big",
              status_code: 200,
              raw_payload: {
                kind: "https",
                request: { method: "GET", url: "https://large.target.local/big", headers: [], body_base64: "" },
                response: { status_code: 200, headers: [], body_base64: largeBodyB64 },
              },
            },
          ],
        },
      });
      assert.equal(largeIngestRes.statusCode, 200);
      assert.equal(largeIngestRes.json().ingested, 1);

      // sort_dir toggles observed_at ordering asc vs desc and rejects invalid values
      const descList = await app.inject({
        method: "GET",
        url: `/canvases/${canvasA1}/traffic?sort_dir=desc&limit=50`,
        headers: { authorization: tokenA.header },
      });
      const ascList = await app.inject({
        method: "GET",
        url: `/canvases/${canvasA1}/traffic?sort_dir=asc&limit=50`,
        headers: { authorization: tokenA.header },
      });
      assert.equal(descList.statusCode, 200);
      assert.equal(ascList.statusCode, 200);
      const descIds = descList.json().items.map((item: { id: string }) => item.id);
      const ascIds = ascList.json().items.map((item: { id: string }) => item.id);
      assert.ok(descIds.length >= 2);
      assert.deepEqual(ascIds, [...descIds].reverse());

      const badSort = await app.inject({
        method: "GET",
        url: `/canvases/${canvasA1}/traffic?sort_dir=invalid`,
        headers: { authorization: tokenA.header },
      });
      assert.equal(badSort.statusCode, 400);
      assert.equal(badSort.json().error_code, "INVALID_SORT_DIR");

      // #1609: >500 synthetic records in real PostgreSQL — post-filter search window must stay identical across sort_dir flips.
      const bulkCanvasId = randomUUID();
      await sql`
        INSERT INTO canvases (id, project_id, title)
        VALUES (${bulkCanvasId}, ${projectB}, 'Bulk Window Canvas')`;
      const [bulkJob] = await sql`
        INSERT INTO jobs (project_id, canvas_id, type, status, agent_snapshot_json)
        VALUES (${projectB}, ${bulkCanvasId}, 'audit', 'running', ${sql.json({ name: "audit", role_kind: "role", network_policy: { allow_egress: true } })})
        RETURNING id`;
      const [bulkAttempt] = await sql`
        INSERT INTO job_attempts (job_id, attempt_no, status, phase)
        VALUES (${bulkJob.id}, 1, 'active', 'agent.ready')
        RETURNING id`;
      const bulkBase = Date.parse("2026-12-10T00:00:00.000Z");
      const bulkRows = Array.from({ length: 520 }, (_, i) => {
        const seq = i + 1;
        return {
          project_id: projectB,
          canvas_id: bulkCanvasId,
          job_id: bulkJob.id,
          attempt_id: bulkAttempt.id,
          seq,
          agent_instance_id: "bulk-agent",
          agent_role: "audit",
          attribution_status: "verified",
          traffic_class: "target",
          protocol: "https",
          capture_status: "complete",
          method: "GET",
          scheme: "https",
          target_host: "bulk.internal",
          target_port: 443,
          path_query: seq === 3 ? "/bulk-old-only" : seq === 515 || seq === 518 ? `/bulk-new-only/${seq}` : `/bulk/${seq}`,
          status_code: 200,
          path_evidence_json: sql.json({
            target_host: "bulk.internal",
            target_port: 443,
            dns_candidates: [],
            configured_proxy_hops: [],
            observed_proxy_entry: null,
            observed_target_ip: "10.0.0.2",
            observed_egress_ip: "172.16.0.2",
            evidence_sources: {
              dns_candidates: "none",
              configured_proxy_hops: "none",
              observed_proxy_entry: "unknown",
              observed_target_ip: "observed",
              observed_egress_ip: "observed",
            },
          }),
          summary_json: sql.json({}),
          blob_bytes: 0,
          expires_at: new Date(bulkBase + 86_400_000 * 30).toISOString(),
          observed_at: new Date(bulkBase + seq * 1000).toISOString(),
        };
      });
      await sql`INSERT INTO traffic_evidence_records ${sql(bulkRows)}`;

      const bulkNewDesc = await app.inject({
        method: "GET",
        url: `/canvases/${bulkCanvasId}/traffic?q=bulk-new-only&search_in=url&sort_dir=desc`,
        headers: { authorization: adminTok.header },
      });
      const bulkNewAsc = await app.inject({
        method: "GET",
        url: `/canvases/${bulkCanvasId}/traffic?q=bulk-new-only&search_in=url&sort_dir=asc`,
        headers: { authorization: adminTok.header },
      });
      assert.equal(bulkNewDesc.statusCode, 200);
      assert.equal(bulkNewAsc.statusCode, 200);
      assert.deepEqual(bulkNewDesc.json().items.map((r: { seq: number }) => r.seq), [518, 515]);
      assert.deepEqual(bulkNewAsc.json().items.map((r: { seq: number }) => r.seq), [515, 518]);
      assert.equal(bulkNewDesc.json().search_window.truncated, true);
      assert.equal(bulkNewDesc.json().search_window.scanned_records, 500);
      assert.equal(bulkNewDesc.json().search_window.total_candidates, 520);
      assert.deepEqual(bulkNewAsc.json().search_window, bulkNewDesc.json().search_window);

      const bulkOldDesc = await app.inject({
        method: "GET",
        url: `/canvases/${bulkCanvasId}/traffic?q=bulk-old-only&search_in=url&sort_dir=desc`,
        headers: { authorization: adminTok.header },
      });
      const bulkOldAsc = await app.inject({
        method: "GET",
        url: `/canvases/${bulkCanvasId}/traffic?q=bulk-old-only&search_in=url&sort_dir=asc`,
        headers: { authorization: adminTok.header },
      });
      assert.equal(bulkOldDesc.statusCode, 200);
      assert.equal(bulkOldAsc.statusCode, 200);
      assert.equal(bulkOldDesc.json().total, 0);
      assert.equal(bulkOldAsc.json().total, 0);
      assert.equal(bulkOldDesc.json().search_window.truncated, true);
      assert.equal(bulkOldAsc.json().search_window.truncated, true);
      assert.equal(bulkOldDesc.json().capture_state, "observed");
      assert.equal(bulkOldAsc.json().capture_state, "observed");
      await sql`DELETE FROM traffic_evidence_records WHERE canvas_id = ${bulkCanvasId}`;
      await sql`DELETE FROM job_attempts WHERE id = ${bulkAttempt.id}`;
      await sql`DELETE FROM jobs WHERE id = ${bulkJob.id}`;
      await sql`DELETE FROM canvases WHERE id = ${bulkCanvasId}`;

      // Closing the Attempt finalizes session and revokes the short-lived token
      await closeTrafficAuditAttempt(jobA1, phase2Att);
      const afterRevoke = await app.inject({
        method: "POST",
        url: `/internal/traffic-audit/v1/attempts/${phase2Att}/ingest`,
        headers: { authorization: `Bearer ${phase2Token}` },
        payload: { records: [] },
      });
      assert.equal(afterRevoke.statusCode, 401);

      // Multi-select scope filtering (project_ids / canvas_ids / job_ids / attempt_ids) + cascading named facets
      const globalAll = await app.inject({
        method: "GET",
        url: "/traffic-audit",
        headers: { authorization: adminTok.header },
      });
      assert.equal(globalAll.statusCode, 200);
      const globalBody = globalAll.json();
      assert.ok(Array.isArray(globalBody.facets.projects) && globalBody.facets.projects.length >= 2);
      assert.ok(globalBody.facets.projects.some((p: { id: string; name: string }) => p.id === projectA && p.name === "Project A"));
      assert.ok(globalBody.facets.projects.some((p: { id: string; name: string }) => p.id === projectB && p.name === "Project B"));
      assert.ok(globalBody.facets.canvases.some((c: { id: string; title: string; project_name: string }) => c.id === canvasA1 && c.title === "Task A1" && c.project_name === "Project A"));
      assert.ok(globalBody.items.every((item: { project_name?: string | null; canvas_title?: string | null }) => Boolean(item.project_name && item.canvas_title)));

      const globalProjectAOnly = await app.inject({
        method: "GET",
        url: `/traffic-audit?project_ids=${projectA}`,
        headers: { authorization: adminTok.header },
      });
      assert.equal(globalProjectAOnly.statusCode, 200);
      const projABody = globalProjectAOnly.json();
      assert.ok(projABody.items.every((item: { project_id: string }) => item.project_id === projectA));
      // Selecting Project A narrows canvases to Project A while keeping projects facet intact for multi-select
      assert.ok(projABody.facets.projects.some((p: { id: string }) => p.id === projectB));
      assert.ok(projABody.facets.canvases.every((c: { project_id: string }) => c.project_id === projectA));

      const multiCanvas = await app.inject({
        method: "GET",
        url: `/projects/${projectA}/traffic?canvas_ids=${canvasA1},${canvasA2}&job_ids=${jobA1},${jobA2Canvas2}`,
        headers: { authorization: tokenA.header },
      });
      assert.equal(multiCanvas.statusCode, 200);
      assert.ok(multiCanvas.json().items.every((item: { job_id: string }) => item.job_id === jobA1 || item.job_id === jobA2Canvas2));
      assert.ok(multiCanvas.json().facets.attempts.every((a: { job_id: string }) => a.job_id === jobA1 || a.job_id === jobA2Canvas2));

      // Project-scoped token must be rejected when passing another project in project_ids or canvas_ids
      const crossMultiProject = await app.inject({
        method: "GET",
        url: `/traffic-audit?project_ids=${projectA},${projectB}`,
        headers: { authorization: tokenA.header },
      });
      assert.equal(crossMultiProject.statusCode, 403);
      const crossMultiCanvas = await app.inject({
        method: "GET",
        url: `/traffic-audit?canvas_ids=${canvasA1},${canvasB1}`,
        headers: { authorization: tokenA.header },
      });
      assert.equal(crossMultiCanvas.statusCode, 403);

      // Retry-idempotent ingest confirmation on isolated PostgreSQL:
      // 1) Lost HTTP 200 response -> full batch retry acks once without duplicating records or drops.
      // 2) Partial commit before disconnect -> retrying full batch lands unwritten records without 23505.
      // 3) Conflicting payload on an existing seq -> explicit 409 TRAFFIC_SEQ_CONFLICT.
      const idempAtt = randomUUID();
      await sql`
        UPDATE job_attempts SET status = 'succeeded', phase = 'terminal'
        WHERE id = ${phase2Att}`;
      await sql`
        INSERT INTO job_attempts (id, job_id, attempt_no, status, phase)
        VALUES (${idempAtt}, ${jobA1}, 100, 'active', 'agent.ready')`;
      await openTrafficCaptureSession({
        projectId: projectA, canvasId: canvasA1, jobId: jobA1, attemptId: idempAtt,
        agentInstanceId: "audit:idemp", agentRole: "audit",
        captureMode: "mitmproxy_transparent", decryptionAuthorized: true,
      }, sql);
      const { token: idempToken } = issueTrafficAuditIngestToken({
        projectId: projectA, canvasId: canvasA1, jobId: jobA1, attemptId: idempAtt,
        agentInstanceId: "audit:idemp", agentRole: "audit", maxBytes: 1024 * 1024,
      });

      const makeHttpAddonRecord = (
        seq: number,
        pathQuery: string,
        bodyText: string,
        extra: { agent_instance_id?: string; agent_role?: string; observed_at?: string } = {},
      ) => ({
        seq,
        traffic_class: "target" as const,
        protocol: "https" as const,
        capture_status: "complete" as const,
        method: "GET",
        scheme: "https",
        target_host: "idemp.target.local",
        target_port: 443,
        path_query: pathQuery,
        status_code: 200,
        agent_instance_id: extra.agent_instance_id ?? "audit:idemp",
        agent_role: extra.agent_role ?? "audit",
        observed_at: extra.observed_at ?? `2026-12-13T12:00:0${seq}.000Z`,
        raw_payload: {
          kind: "https" as const,
          request: { method: "GET", url: `https://idemp.target.local${pathQuery}`, headers: [], body_base64: "" },
          response: { status_code: 200, headers: [], body_base64: Buffer.from(bodyText, "utf8").toString("base64") },
        },
      });

      const rec0 = makeHttpAddonRecord(0, "/batch-a-0", "alpha-0");
      const rec1 = makeHttpAddonRecord(1, "/batch-a-1", "alpha-1");
      const firstBatch = {
        records: [rec0, rec1],
        dropped_delta: 2,
        dropped_total: 2,
        alert_code: "shipper_dropped",
        alert_message: "simulated queue overflow before batch a",
        session_status: "incomplete" as const,
      };
      const firstRes = await app.inject({
        method: "POST",
        url: `/internal/traffic-audit/v1/attempts/${idempAtt}/ingest`,
        headers: { authorization: `Bearer ${idempToken}` },
        payload: firstBatch,
      });
      assert.equal(firstRes.statusCode, 200, firstRes.payload);
      assert.equal(firstRes.json().ingested, 2);
      assert.equal(firstRes.json().duplicates, 0);
      assert.equal(firstRes.json().degraded_duplicates, 0);
      assert.equal(firstRes.json().dropped_recorded, 2);

      const [sessionAfterFirst] = await sql<{
        records_captured: number;
        records_dropped: number;
        bytes_captured: string;
        alert_message: string | null;
      }[]>`
        SELECT records_captured, records_dropped, bytes_captured, alert_message
        FROM traffic_capture_sessions
        WHERE job_id = ${jobA1} AND attempt_id = ${idempAtt}`;
      assert.equal(Number(sessionAfterFirst?.records_captured), 2);
      assert.equal(Number(sessionAfterFirst?.records_dropped), 2);
      assert.ok(Number(sessionAfterFirst?.bytes_captured) > 0);

      // Path 1: lost HTTP 200 response -> exact retry of batch + dropped_total must not duplicate rows or counters.
      const lostRespRetry = await app.inject({
        method: "POST",
        url: `/internal/traffic-audit/v1/attempts/${idempAtt}/ingest`,
        headers: { authorization: `Bearer ${idempToken}` },
        payload: firstBatch,
      });
      assert.equal(lostRespRetry.statusCode, 200, lostRespRetry.payload);
      assert.equal(lostRespRetry.json().ingested, 0);
      assert.equal(lostRespRetry.json().duplicates, 2);
      assert.equal(lostRespRetry.json().degraded_duplicates, 0);
      assert.equal(lostRespRetry.json().dropped_recorded, 0);

      const [sessionAfterRetry] = await sql<{
        records_captured: number;
        records_dropped: number;
        bytes_captured: string;
        alert_message: string | null;
      }[]>`
        SELECT records_captured, records_dropped, bytes_captured, alert_message
        FROM traffic_capture_sessions
        WHERE job_id = ${jobA1} AND attempt_id = ${idempAtt}`;
      assert.equal(Number(sessionAfterRetry?.records_captured), 2);
      assert.equal(Number(sessionAfterRetry?.records_dropped), 2);
      assert.equal(String(sessionAfterRetry?.bytes_captured), String(sessionAfterFirst?.bytes_captured));
      assert.equal(sessionAfterRetry?.alert_message, "simulated queue overflow before batch a");

      // Single-record metadata-only fallback probe on already-committed seq=0 preserves intact complete record
      // and is counted distinctly as degraded_duplicates rather than provable duplicates.
      const fallbackProbeRes = await app.inject({
        method: "POST",
        url: `/internal/traffic-audit/v1/attempts/${idempAtt}/ingest`,
        headers: { authorization: `Bearer ${idempToken}` },
        payload: {
          records: [
            {
              ...rec0,
              raw_payload: undefined,
              capture_status: "truncated",
              visibility_reason: "ingest_payload_too_large",
            },
          ],
        },
      });
      assert.equal(fallbackProbeRes.statusCode, 200, fallbackProbeRes.payload);
      assert.equal(fallbackProbeRes.json().ingested, 0);
      assert.equal(fallbackProbeRes.json().duplicates, 0);
      assert.equal(fallbackProbeRes.json().degraded_duplicates, 1);
      const [seq0Row] = await sql<{ capture_status: string; blob_sha256: string | null }[]>`
        SELECT capture_status, blob_sha256 FROM traffic_evidence_records
        WHERE job_id = ${jobA1} AND attempt_id = ${idempAtt} AND seq = 0`;
      assert.equal(seq0Row?.capture_status, "complete");
      assert.ok(seq0Row?.blob_sha256);

      // Path 2: partial commit before disconnect (seq=2 committed, seq=3 and new drop not yet written).
      const rec2 = makeHttpAddonRecord(2, "/batch-b-2", "beta-2");
      const rec3 = makeHttpAddonRecord(3, "/batch-b-3", "beta-3");
      await ingestTrafficRecord({
        projectId: projectA,
        canvasId: canvasA1,
        jobId: jobA1,
        attemptId: idempAtt,
        seq: 2,
        agentInstanceId: "audit:idemp",
        agentRole: "audit",
        trafficClass: "target",
        protocol: "https",
        captureStatus: "complete",
        method: "GET",
        scheme: "https",
        targetHost: "idemp.target.local",
        targetPort: 443,
        pathQuery: "/batch-b-2",
        statusCode: 200,
        observedAt: rec2.observed_at,
        rawPayload: rec2.raw_payload,
      }, { db: sql, blobStore });

      const partialRetryRes = await app.inject({
        method: "POST",
        url: `/internal/traffic-audit/v1/attempts/${idempAtt}/ingest`,
        headers: { authorization: `Bearer ${idempToken}` },
        payload: {
          records: [rec2, rec3],
          dropped_delta: 1,
          dropped_total: 3,
          alert_code: "shipper_dropped",
          alert_message: "one more drop during batch b",
          session_status: "incomplete",
        },
      });
      assert.equal(partialRetryRes.statusCode, 200, partialRetryRes.payload);
      assert.equal(partialRetryRes.json().ingested, 1);
      assert.equal(partialRetryRes.json().duplicates, 1);
      assert.equal(partialRetryRes.json().degraded_duplicates, 0);
      assert.equal(partialRetryRes.json().dropped_recorded, 1);

      const persistedSeqs = await sql<{ seq: number; path_query: string }[]>`
        SELECT seq, path_query FROM traffic_evidence_records
        WHERE job_id = ${jobA1} AND attempt_id = ${idempAtt}
        ORDER BY seq ASC`;
      assert.deepEqual(
        persistedSeqs.map((row) => [Number(row.seq), row.path_query]),
        [[0, "/batch-a-0"], [1, "/batch-a-1"], [2, "/batch-b-2"], [3, "/batch-b-3"]],
      );
      const [sessionAfterPartial] = await sql<{ records_captured: number; records_dropped: number }[]>`
        SELECT records_captured, records_dropped
        FROM traffic_capture_sessions
        WHERE job_id = ${jobA1} AND attempt_id = ${idempAtt}`;
      assert.equal(Number(sessionAfterPartial?.records_captured), 4);
      assert.equal(Number(sessionAfterPartial?.records_dropped), 3);

      // Path 3: same seq with different path, body, attribution, or explicit observed_at -> 409 TRAFFIC_SEQ_CONFLICT.
      const conflictPathRes = await app.inject({
        method: "POST",
        url: `/internal/traffic-audit/v1/attempts/${idempAtt}/ingest`,
        headers: { authorization: `Bearer ${idempToken}` },
        payload: { records: [makeHttpAddonRecord(2, "/conflicting-path", "beta-2")] },
      });
      assert.equal(conflictPathRes.statusCode, 409, conflictPathRes.payload);
      assert.equal(conflictPathRes.json().error_code, "TRAFFIC_SEQ_CONFLICT");
      assert.equal(conflictPathRes.json().seq, 2);
      assert.ok((conflictPathRes.json().mismatched_fields as string[]).includes("path_query"));

      const conflictBodyRes = await app.inject({
        method: "POST",
        url: `/internal/traffic-audit/v1/attempts/${idempAtt}/ingest`,
        headers: { authorization: `Bearer ${idempToken}` },
        payload: { records: [makeHttpAddonRecord(3, "/batch-b-3", "DIFFERENT-BODY")] },
      });
      assert.equal(conflictBodyRes.statusCode, 409, conflictBodyRes.payload);
      assert.equal(conflictBodyRes.json().error_code, "TRAFFIC_SEQ_CONFLICT");
      assert.equal(conflictBodyRes.json().seq, 3);
      assert.ok((conflictBodyRes.json().mismatched_fields as string[]).includes("blob_sha256"));

      // Same seq/request/response but changed agent_instance_id or agent_role -> 409 conflict.
      const conflictAgentRes = await app.inject({
        method: "POST",
        url: `/internal/traffic-audit/v1/attempts/${idempAtt}/ingest`,
        headers: { authorization: `Bearer ${idempToken}` },
        payload: { records: [makeHttpAddonRecord(2, "/batch-b-2", "beta-2", { agent_instance_id: "audit:different-subagent" })] },
      });
      assert.equal(conflictAgentRes.statusCode, 409, conflictAgentRes.payload);
      assert.equal(conflictAgentRes.json().error_code, "TRAFFIC_SEQ_CONFLICT");
      assert.ok((conflictAgentRes.json().mismatched_fields as string[]).includes("agent_instance_id"));

      const conflictRoleRes = await app.inject({
        method: "POST",
        url: `/internal/traffic-audit/v1/attempts/${idempAtt}/ingest`,
        headers: { authorization: `Bearer ${idempToken}` },
        payload: { records: [makeHttpAddonRecord(2, "/batch-b-2", "beta-2", { agent_role: "verify" })] },
      });
      assert.equal(conflictRoleRes.statusCode, 409, conflictRoleRes.payload);
      assert.equal(conflictRoleRes.json().error_code, "TRAFFIC_SEQ_CONFLICT");
      assert.ok((conflictRoleRes.json().mismatched_fields as string[]).includes("agent_role"));

      // Same seq/request/response/agent but changed explicit observed_at -> 409 conflict.
      const conflictTimeRes = await app.inject({
        method: "POST",
        url: `/internal/traffic-audit/v1/attempts/${idempAtt}/ingest`,
        headers: { authorization: `Bearer ${idempToken}` },
        payload: { records: [makeHttpAddonRecord(2, "/batch-b-2", "beta-2", { observed_at: "2026-12-13T12:09:59.000Z" })] },
      });
      assert.equal(conflictTimeRes.statusCode, 409, conflictTimeRes.payload);
      assert.equal(conflictTimeRes.json().error_code, "TRAFFIC_SEQ_CONFLICT");
      assert.ok((conflictTimeRes.json().mismatched_fields as string[]).includes("observed_at"));

      const [sessionAfterConflict] = await sql<{ records_captured: number; records_dropped: number }[]>`
        SELECT records_captured, records_dropped
        FROM traffic_capture_sessions
        WHERE job_id = ${jobA1} AND attempt_id = ${idempAtt}`;
      assert.equal(Number(sessionAfterConflict?.records_captured), 4);
      assert.equal(Number(sessionAfterConflict?.records_dropped), 3);

      await closeTrafficAuditAttempt(jobA1, idempAtt);

      // Path 4: quota-truncated row proves identical retry via unpersisted_payload_sha256,
      // and explicitly rejects same-metadata / different-body retry with 409 TRAFFIC_SEQ_CONFLICT.
      const quotaAtt = randomUUID();
      await sql`
        UPDATE job_attempts SET status = 'succeeded', phase = 'terminal'
        WHERE id = ${idempAtt}`;
      await sql`
        INSERT INTO job_attempts (id, job_id, attempt_no, status, phase)
        VALUES (${quotaAtt}, ${jobA1}, 101, 'active', 'agent.ready')`;
      await openTrafficCaptureSession({
        projectId: projectA, canvasId: canvasA1, jobId: jobA1, attemptId: quotaAtt,
        agentInstanceId: "audit:quota", agentRole: "audit",
        captureMode: "mitmproxy_transparent", decryptionAuthorized: true,
      }, sql);
      const { token: quotaToken } = issueTrafficAuditIngestToken({
        projectId: projectA, canvasId: canvasA1, jobId: jobA1, attemptId: quotaAtt,
        agentInstanceId: "audit:quota", agentRole: "audit", maxBytes: 16,
      });
      const quotaRecOriginal = makeHttpAddonRecord(0, "/quota-path", "ORIGINAL-LARGE-PAYLOAD", {
        agent_instance_id: "audit:quota",
        observed_at: "2026-12-13T12:10:00.000Z",
      });
      const quotaFirst = await app.inject({
        method: "POST",
        url: `/internal/traffic-audit/v1/attempts/${quotaAtt}/ingest`,
        headers: { authorization: `Bearer ${quotaToken}` },
        payload: { records: [quotaRecOriginal] },
      });
      assert.equal(quotaFirst.statusCode, 200, quotaFirst.payload);
      assert.equal(quotaFirst.json().ingested, 1);

      const quotaSameRetry = await app.inject({
        method: "POST",
        url: `/internal/traffic-audit/v1/attempts/${quotaAtt}/ingest`,
        headers: { authorization: `Bearer ${quotaToken}` },
        payload: { records: [quotaRecOriginal] },
      });
      assert.equal(quotaSameRetry.statusCode, 200, quotaSameRetry.payload);
      assert.equal(quotaSameRetry.json().ingested, 0);
      assert.equal(quotaSameRetry.json().duplicates, 1);
      assert.equal(quotaSameRetry.json().degraded_duplicates, 0);

      const quotaDiffBody = makeHttpAddonRecord(0, "/quota-path", "MUTATED-DIFFERENT-PAYLOAD", {
        agent_instance_id: "audit:quota",
        observed_at: "2026-12-13T12:10:00.000Z",
      });
      const quotaConflict = await app.inject({
        method: "POST",
        url: `/internal/traffic-audit/v1/attempts/${quotaAtt}/ingest`,
        headers: { authorization: `Bearer ${quotaToken}` },
        payload: { records: [quotaDiffBody] },
      });
      assert.equal(quotaConflict.statusCode, 409, quotaConflict.payload);
      assert.equal(quotaConflict.json().error_code, "TRAFFIC_SEQ_CONFLICT");
      assert.ok((quotaConflict.json().mismatched_fields as string[]).includes("payload_sha256"));

      const [quotaSession] = await sql<{ records_captured: number; records_dropped: number }[]>`
        SELECT records_captured, records_dropped
        FROM traffic_capture_sessions
        WHERE job_id = ${jobA1} AND attempt_id = ${quotaAtt}`;
      assert.equal(Number(quotaSession?.records_captured), 1);
      assert.equal(Number(quotaSession?.records_dropped), 1);

      await closeTrafficAuditAttempt(jobA1, quotaAtt);

      // 9. #1609 P1-5: Real Provider credential delivery chain + real traffic_audit_addon.py shipper -> live Fastify Scheduler -> PostgreSQL + BlobStore acceptance.
      // Real mitmdump --mode transparent + NET_ADMIN + 512 MiB cgroup memory cap is verified in deploy/opensandbox/mitmproxy/traffic-audit-mitmdump.integration.test.mjs.
      const p15Project = randomUUID(), p15Canvas = randomUUID(), p15CredId = randomUUID();
      const p15Job1 = randomUUID(), p15Job2 = randomUUID(), p15Att1 = randomUUID(), p15Att2 = randomUUID();
      const p15AttRetry = randomUUID(), p15AttUnknown = randomUUID();
      const p15ProviderSecret = "sk-p15-longterm-provider-secret-never-archived";
      const p15AddonWorkDir = await mkdtemp(path.join(tmpdir(), "traffic-audit-p15-addon-"));
      const upstreamLlmCalls: Array<{ authorization: string; path: string }> = [];
      const mockUpstreamLlm = http.createServer((req, res) => {
        req.resume();
        req.on("end", () => {
          upstreamLlmCalls.push({ authorization: String(req.headers.authorization ?? ""), path: String(req.url ?? "") });
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ id: "chatcmpl-p15", object: "chat.completion", model: "gpt-p15-test", choices: [{ index: 0, message: { role: "assistant", content: "p15-gateway-ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 } }));
        });
      });
      await new Promise<void>((resolve) => mockUpstreamLlm.listen(0, "127.0.0.1", resolve));
      const mockUpstreamLlmPort = (mockUpstreamLlm.address() as net.AddressInfo).port;

      try {
        const [{ encryptSecret }, gatewayMod, { freezeGatewayProviderBinding }, { buildAttemptState }] = await Promise.all([
          import("../../credentials.js"), import("../../gateway.js"), import("../../gateway-provider-binding.js"), import("../job-attempt/index.js"),
        ]);
        await sql`INSERT INTO projects (id, name) VALUES (${p15Project}, 'Project P15 Isolated')`;
        const encryptedP15 = encryptSecret(p15ProviderSecret);
        await sql`
          INSERT INTO credentials (id, name, kind, provider, project_id, ciphertext, nonce, auth_tag, fingerprint, last4, public_metadata_json)
          VALUES (${p15CredId}, 'p15-real-provider', 'llm_provider', 'openai', ${p15Project}, ${encryptedP15.ciphertext}, ${encryptedP15.nonce}, ${encryptedP15.auth_tag}, 'p15-fp', '9999', ${sql.json({ base_url: `http://127.0.0.1:${mockUpstreamLlmPort}/v1` })})`;
        const [p15CredRow] = await sql`SELECT * FROM credentials WHERE id = ${p15CredId}`;
        const p15GatewayBinding = freezeGatewayProviderBinding(p15CredRow as never);
        await sql`
          INSERT INTO canvases (id, project_id, title, target_json)
          VALUES (${p15Canvas}, ${p15Project}, 'Task P15 Isolated', ${sql.json({ network_policy: { allow_egress: true } })})`;
        await sql`
          INSERT INTO project_traffic_audit_policies (project_id, enabled, allow_tls_decryption, authorized_scope_json)
          VALUES (${p15Project}, true, true, ${sql.json({ targets: ["127.0.0.1", "p15-target.local"] })})`;
        const p15FrozenSnap = {
          name: "audit", role_kind: "role", agent_cli: "pi", pi_extensions: [],
          credential_id: p15CredId, credential_provider: "openai", upstream_model: "gpt-p15-test", settings_config_json: {},
          runtime_knobs: { job_token_max_requests: 0, stall_sec: 600, timeout_sec: 3600, provision_timeout_sec: 600, sources: {} },
          gateway_provider_binding: p15GatewayBinding,
          network_policy: { allow_egress: true }, traffic_audit: { enabled: true, allow_tls_decryption: true },
        };
        await sql`
          INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json, started_at, timeout_sec, lease_expires_at) VALUES
            (${p15Job1}, ${p15Project}, ${p15Canvas}, 'audit', 'running', ${sql.json(p15FrozenSnap)}, now(), 3600, now() + interval '1 hour'),
            (${p15Job2}, ${p15Project}, ${p15Canvas}, 'verify', 'running', ${sql.json({ ...p15FrozenSnap, name: "verify" })}, now(), 3600, now() + interval '1 hour')`;
        await sql`
          INSERT INTO job_attempts (id, job_id, attempt_no, status, phase, state_json) VALUES
            (${p15Att1}, ${p15Job1}, 1, 'active', 'agent.ready', ${sql.json(buildAttemptState({ attemptId: p15Att1, jobId: p15Job1, attemptNo: 1, phase: "agent.ready" }) as never)}),
            (${p15Att2}, ${p15Job2}, 1, 'active', 'agent.ready', ${sql.json(buildAttemptState({ attemptId: p15Att2, jobId: p15Job2, attemptNo: 1, phase: "agent.ready" }) as never)})`;
        const p15JobToken = await gatewayMod.mintJobToken({ jobId: p15Job1, projectId: p15Project, credentialId: p15CredId, maxRequests: 0, maxTokens: 0 });

        const p15Token = await createToken("proj-p15-reader", ["projects:read", "projects:write", "tasks:read"], p15Project);

        // Bind Fastify on an ephemeral loopback port so the REAL Python addon shipper connects over real HTTP.
        await app.listen({ host: "127.0.0.1", port: 0 });
        const schedulerPort = (app.server.address() as net.AddressInfo).port;
        const schedulerOrigin = `http://127.0.0.1:${schedulerPort}`;

        for (const spec of [
          { jobId: p15Job1, attemptId: p15Att1, agentInstanceId: "audit:p15-main", agentRole: "audit" },
          { jobId: p15Job2, attemptId: p15Att2, agentInstanceId: "verify:p15-concurrent", agentRole: "verify" },
        ]) {
          await openTrafficCaptureSession({
            projectId: p15Project,
            canvasId: p15Canvas,
            jobId: spec.jobId,
            attemptId: spec.attemptId,
            agentInstanceId: spec.agentInstanceId,
            agentRole: spec.agentRole,
            captureMode: "mitmproxy_transparent",
            decryptionAuthorized: true,
          }, sql);
        }

        const tok1 = issueTrafficAuditIngestToken({
          projectId: p15Project, canvasId: p15Canvas, jobId: p15Job1, attemptId: p15Att1,
          agentInstanceId: "audit:p15-main", agentRole: "audit", maxBytes: 4 * 1024 * 1024,
        }).token;
        const tok2 = issueTrafficAuditIngestToken({
          projectId: p15Project, canvasId: p15Canvas, jobId: p15Job2, attemptId: p15Att2,
          agentInstanceId: "verify:p15-concurrent", agentRole: "verify", maxBytes: 4 * 1024 * 1024,
        }).token;

        // Verify real OpenSandbox provision mapping never exposes ingestToken or long-term provider secret in main sandbox env/metadata.
        const { mapOpenSandboxCreateInput } = await import("@deepsonar/runtime-sandbox");
        const sandboxSpec = mapOpenSandboxCreateInput({
          jobId: p15Job1,
          attemptId: p15Att1,
          image: "deepsonar-base@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          network: "egress",
          limits: { cpu: 2, memoryMiB: 2048, pidsLimit: 512 },
          trafficAudit: {
            enabled: true,
            allowTlsDecryption: true,
            maxBytes: 4 * 1024 * 1024,
            agentInstanceId: "audit:p15-main",
            agentRole: "audit",
            platformHosts: ["scheduler.internal"],
          },
        });
        const sandboxSpecJson = JSON.stringify(sandboxSpec);
        assert.equal(sandboxSpecJson.includes(tok1), false, "ingestToken must never enter OpenSandbox main container spec");
        assert.equal(sandboxSpecJson.includes(p15ProviderSecret), false, "provider secret must never enter OpenSandbox spec");

        const gwResp = await fetch(`${schedulerOrigin}/gateway/v1/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${p15JobToken.plaintext}` },
          body: JSON.stringify({ model: "gpt-p15-test", messages: [{ role: "user", content: "ping" }] }),
        });
        assert.equal(gwResp.status, 200, `real gateway delivery call failed: ${await gwResp.clone().text()}`);
        assert.equal(((await gwResp.json()) as { choices?: Array<{ message?: { content?: string } }> }).choices?.[0]?.message?.content, "p15-gateway-ok");
        assert.equal(upstreamLlmCalls.length, 1);
        assert.equal(upstreamLlmCalls[0]?.authorization, `Bearer ${p15ProviderSecret}`);
        assert.equal(upstreamLlmCalls[0]?.authorization.includes(p15JobToken.plaintext), false);

        const addonPath = path.resolve(
          path.dirname(fileURLToPath(import.meta.url)),
          "../../../../../deploy/opensandbox/mitmproxy/traffic_audit_addon.py",
        );
        const readyFile = path.join(p15AddonWorkDir, "midstream-ready.flag");
        const continueFile = path.join(p15AddonWorkDir, "midstream-continue.flag");
        const stage1Cfg = {
          addon_path: addonPath,
          work_dir: p15AddonWorkDir,
          target_port: targetPort,
          scheduler_origin: schedulerOrigin,
          ready_file: readyFile,
          continue_file: continueFile,
          provider_secret: p15ProviderSecret,
          att1: { job_id: p15Job1, attempt_id: p15Att1, token: tok1, agent_instance_id: "audit:p15-main", agent_role: "audit" },
          att2: { job_id: p15Job2, attempt_id: p15Att2, token: tok2, agent_instance_id: "verify:p15-concurrent", agent_role: "verify" },
        };
        const pyStage1 = `
import importlib.util, json, sys, threading, time, urllib.request
from pathlib import Path
from types import SimpleNamespace

cfg = json.loads(sys.argv[1])
spec = importlib.util.spec_from_file_location("traffic_audit_addon", cfg["addon_path"])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
Addon = mod.DeepSonarTrafficAuditAddon

class Headers(dict): pass

def make_flow(host, port, scheme, path, method="GET", req_headers=None, req_body=b"", status=200, resp_headers=None, resp_body=b""):
    return SimpleNamespace(
        request=SimpleNamespace(
            host=host, pretty_host=host, port=port, scheme=scheme, method=method,
            path=path, pretty_url=f"{scheme}://{host}:{port}{path}",
            headers=Headers(req_headers or {}), raw_content=req_body,
        ),
        response=SimpleNamespace(
            status_code=status, headers=Headers(resp_headers or {}), raw_content=resp_body, stream=False,
        ),
        server_conn=SimpleNamespace(peername=("127.0.0.1", port), sockname=("127.0.0.1", 50000)),
        error=None, metadata={},
    )

wdir = Path(cfg["work_dir"])
dir1, dir2 = wdir / "att1", wdir / "att2"
dir1.mkdir(parents=True, exist_ok=True)
dir2.mkdir(parents=True, exist_ok=True)
cfg1_path, cfg2_path = wdir / "ingest1.json", wdir / "ingest2.json"

a1 = Addon(
    output_dir=str(dir1),
    control_hosts={"scheduler.internal"},
    gateway_hosts={"deepsonar-gateway-proxy"},
    ingest_config_path=str(cfg1_path),
    shipper_poll_interval_s=0.05,
    shipper_retry_delays_s=(0.05,),
    stream_segment_bytes=28,
    ws_segment_frames=2,
)
a2 = Addon(
    output_dir=str(dir2),
    control_hosts={"scheduler.internal"},
    gateway_hosts={"deepsonar-gateway-proxy"},
    ingest_config_path=str(cfg2_path),
    shipper_poll_interval_s=0.05,
    shipper_retry_delays_s=(0.05,),
)
try:
    cfg1_path.write_text(json.dumps({
        "ingest_url": f"{cfg['scheduler_origin']}/internal/traffic-audit/v1/attempts/{cfg['att1']['attempt_id']}",
        "ingest_token": cfg["att1"]["token"],
        "job_id": cfg["att1"]["job_id"],
        "attempt_id": cfg["att1"]["attempt_id"],
        "agent_instance_id": cfg["att1"]["agent_instance_id"],
        "agent_role": cfg["att1"]["agent_role"],
        "max_bytes": 4 * 1024 * 1024,
        "platform_hosts": ["scheduler.internal"],
    }), encoding="utf-8")
    cfg2_path.write_text(json.dumps({
        "ingest_url": f"{cfg['scheduler_origin']}/internal/traffic-audit/v1/attempts/{cfg['att2']['attempt_id']}",
        "ingest_token": cfg["att2"]["token"],
        "job_id": cfg["att2"]["job_id"],
        "attempt_id": cfg["att2"]["attempt_id"],
        "agent_instance_id": cfg["att2"]["agent_instance_id"],
        "agent_role": cfg["att2"]["agent_role"],
        "max_bytes": 4 * 1024 * 1024,
        "platform_hosts": ["scheduler.internal"],
    }), encoding="utf-8")

    # Real local controlled HTTP exchange on 127.0.0.1
    with urllib.request.urlopen(f"http://127.0.0.1:{cfg['target_port']}/p15-target-check") as resp:
        local_body = resp.read()
    a1.record_http_flow(make_flow(
        "p15-target.local", cfg["target_port"], "http", "/p15-target-check",
        resp_headers={"Content-Type": "application/json"}, resp_body=local_body,
    ))

    # Loop guard: internal ingest request carrying ingest_token and synthetic provider secret MUST NOT be recorded.
    internal_flow = make_flow(
        "127.0.0.1", 80, "http", f"/internal/traffic-audit/v1/attempts/{cfg['att1']['attempt_id']}/ingest",
        method="POST",
        req_headers={
            "Authorization": f"Bearer {cfg['att1']['token']}",
            "X-Synthetic-Provider-Key": cfg["provider_secret"],
        },
        req_body=json.dumps({"token": cfg["att1"]["token"], "provider_key": cfg["provider_secret"]}).encode("utf-8"),
    )
    assert a1.record_http_flow(internal_flow) is None, "loop guard failed to skip internal ingest"

    # Platform control & model gateway traffic (must NOT enter target evidence).
    a1.record_http_flow(make_flow("scheduler.internal", 3100, "http", "/control/v1/events", method="POST", req_body=b'{"op":"emit"}', resp_body=b'{"ok":true}'))
    a1.record_http_flow(make_flow("deepsonar-gateway-proxy", 8080, "http", "/v1/messages", method="POST", req_body=b'{"synthetic":true}', resp_body=b'{"ok":true}'))

    # Concurrent attempt 2 runs in parallel thread.
    def ship_peer():
        a2.record_http_flow(make_flow("p15-target.local", cfg["target_port"], "http", "/p15-concurrent-peer", resp_body=b"peer-ok"))
        assert a2._shipper.flush(timeout_s=5.0)
    t_peer = threading.Thread(target=ship_peer)
    t_peer.start()

    # Open long-lived SSE & WSS flows and flush segment 0 while BOTH connections remain open!
    sse_flow = make_flow("p15-target.local", 443, "https", "/p15-sse-live", resp_headers={"Content-Type": "text/event-stream"}, resp_body=b"")
    a1.responseheaders(sse_flow)
    sse_flow.response.stream(b"event: seg0\\ndata: live-sse-segment-zero\\n\\n")

    ws_msgs = [
        SimpleNamespace(from_client=True, type="text", is_text=True, content=b"p15-ws-frame-0"),
        SimpleNamespace(from_client=False, type="binary", is_text=False, content=b"\\xde\\xad\\xbe\\xef"),
    ]
    ws_flow = SimpleNamespace(
        request=SimpleNamespace(host="p15-target.local", pretty_host="p15-target.local", port=443, scheme="https", path="/p15-ws-live"),
        websocket=SimpleNamespace(messages=ws_msgs, close_code=None, close_reason=""),
        metadata={},
    )
    a1.websocket_message(ws_flow)
    assert a1._shipper.flush(timeout_s=5.0)
    t_peer.join(timeout=10.0)
    assert not t_peer.is_alive()

    # Signal Node to inspect PostgreSQL WHILE SSE & WS are still open!
    Path(cfg["ready_file"]).write_text("ready", encoding="utf-8")
    deadline = time.monotonic() + 15.0
    while not Path(cfg["continue_file"]).exists():
        if time.monotonic() > deadline:
            raise TimeoutError("timed out waiting for Node mid-stream check")
        time.sleep(0.05)

    # Now finish SSE & WS connections -> emit final segment 1 for both.
    sse_flow.response.stream(b"data: tail-seg1\\n\\n")
    sse_flow.response.stream(b"")
    a1.response(sse_flow)

    ws_msgs.append(SimpleNamespace(from_client=True, type="text", is_text=True, content=b"p15-ws-frame-2-tail"))
    ws_flow.websocket.close_code = 1000
    ws_flow.websocket.close_reason = "normal"
    a1.websocket_end(ws_flow)
    assert a1._shipper.flush(timeout_s=5.0)
finally:
    a1.done()
    a2.done()
`;

        const stage1Proc = spawn("python3", ["-c", pyStage1, JSON.stringify(stage1Cfg)], {
          stdio: ["ignore", "pipe", "pipe"],
        });
        let stage1Stderr = "";
        stage1Proc.stderr.on("data", (chunk: Buffer) => { stage1Stderr += chunk.toString("utf8"); });
        const stage1Exit = new Promise<number | null>((resolve, reject) => {
          stage1Proc.on("error", reject);
          stage1Proc.on("close", resolve);
        });

        // Wait until real addon flushed SSE & WS segment 0 mid-connection!
        const waitDeadline = Date.now() + 15_000;
        while (Date.now() < waitDeadline) {
          try {
            await access(readyFile);
            break;
          } catch {
            await new Promise((r) => setTimeout(r, 50));
          }
        }
        await access(readyFile);

        // Verify mid-connection SSE & WS segment 0 are ALREADY persisted in PostgreSQL BEFORE connection close!
        const midSseRes = await app.inject({
          method: "GET",
          url: `/canvases/${p15Canvas}/traffic?attempt_id=${p15Att1}&protocol=sse`,
          headers: { authorization: p15Token.header },
        });
        assert.equal(midSseRes.statusCode, 200);
        assert.equal(midSseRes.json().total, 1, "SSE segment 0 must be persisted while stream is still open");
        assert.equal(midSseRes.json().items[0].summary.segment_index, 0);
        assert.equal(midSseRes.json().items[0].summary.segment_final, false);
        assert.equal(midSseRes.json().items[0].visibility_reason, "stream_segment");

        const midWsRes = await app.inject({
          method: "GET",
          url: `/canvases/${p15Canvas}/traffic?attempt_id=${p15Att1}&protocol=wss`,
          headers: { authorization: p15Token.header },
        });
        assert.equal(midWsRes.statusCode, 200);
        assert.equal(midWsRes.json().total, 1, "WS segment 0 must be persisted mid-connection before websocket_end");
        assert.equal(midWsRes.json().items[0].summary.segment_index, 0);
        assert.equal(midWsRes.json().items[0].summary.segment_final, false);
        assert.equal(midWsRes.json().items[0].summary.frame_count, 2);

        await writeFile(continueFile, "go", "utf8");
        const stage1Code = await stage1Exit;
        assert.equal(stage1Code, 0, `Python stage1 addon failed (code=${stage1Code}):\n${stage1Stderr}`);

        await closeTrafficAuditAttempt(p15Job1, p15Att1);
        await closeTrafficAuditAttempt(p15Job2, p15Att2);

        // Stage 2: Retry Attempt (job1 attempt_no=2) + Unattributed Attempt (job2 attempt_no=2, agent_instance_id=null).
        await sql`UPDATE job_attempts SET status = 'succeeded', phase = 'terminal' WHERE id IN (${p15Att1}, ${p15Att2})`;
        await sql`
          INSERT INTO job_attempts (id, job_id, attempt_no, status, phase) VALUES
            (${p15AttRetry}, ${p15Job1}, 2, 'active', 'agent.ready'),
            (${p15AttUnknown}, ${p15Job2}, 2, 'active', 'agent.ready')`;
        await openTrafficCaptureSession({
          projectId: p15Project, canvasId: p15Canvas, jobId: p15Job1, attemptId: p15AttRetry,
          agentInstanceId: "audit:p15-retry", agentRole: "audit",
          captureMode: "mitmproxy_transparent", decryptionAuthorized: true,
        }, sql);
        await openTrafficCaptureSession({
          projectId: p15Project, canvasId: p15Canvas, jobId: p15Job2, attemptId: p15AttUnknown,
          agentInstanceId: null, agentRole: "unknown",
          captureMode: "mitmproxy_transparent", decryptionAuthorized: true,
        }, sql);
        const tokRetry = issueTrafficAuditIngestToken({
          projectId: p15Project, canvasId: p15Canvas, jobId: p15Job1, attemptId: p15AttRetry,
          agentInstanceId: "audit:p15-retry", agentRole: "audit", maxBytes: 4 * 1024 * 1024,
        }).token;
        const tokUnknown = issueTrafficAuditIngestToken({
          projectId: p15Project, canvasId: p15Canvas, jobId: p15Job2, attemptId: p15AttUnknown,
          agentInstanceId: null, agentRole: "unknown", maxBytes: 4 * 1024 * 1024,
        }).token;

        const stage2Cfg = {
          addon_path: addonPath,
          work_dir: p15AddonWorkDir,
          target_port: targetPort,
          scheduler_origin: schedulerOrigin,
          retry: { job_id: p15Job1, attempt_id: p15AttRetry, token: tokRetry, agent_instance_id: "audit:p15-retry", agent_role: "audit" },
          unknown: { job_id: p15Job2, attempt_id: p15AttUnknown, token: tokUnknown, agent_instance_id: null, agent_role: "unknown" },
        };
        const pyStage2 = `
import importlib.util, json, sys
from pathlib import Path
from types import SimpleNamespace

cfg = json.loads(sys.argv[1])
spec = importlib.util.spec_from_file_location("traffic_audit_addon", cfg["addon_path"])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
Addon = mod.DeepSonarTrafficAuditAddon

class Headers(dict): pass

def make_flow(path, body):
    return SimpleNamespace(
        request=SimpleNamespace(
            host="p15-target.local", pretty_host="p15-target.local", port=cfg["target_port"], scheme="http",
            method="GET", path=path, pretty_url=f"http://p15-target.local:{cfg['target_port']}{path}",
            headers=Headers({}), raw_content=b"",
        ),
        response=SimpleNamespace(status_code=200, headers=Headers({"Content-Type": "text/plain"}), raw_content=body, stream=False),
        server_conn=SimpleNamespace(peername=("127.0.0.1", cfg["target_port"]), sockname=("127.0.0.1", 50001)),
        error=None, metadata={},
    )

wdir = Path(cfg["work_dir"])
for key, path, body in [("retry", "/p15-retry-only", b"retry-ok"), ("unknown", "/p15-unattributed-only", b"unknown-ok")]:
    d = wdir / key
    d.mkdir(parents=True, exist_ok=True)
    entry = cfg[key]
    addon = Addon(
        output_dir=str(d),
        ingest_url=f"{cfg['scheduler_origin']}/internal/traffic-audit/v1/attempts/{entry['attempt_id']}",
        ingest_token=entry["token"],
        job_id=entry["job_id"],
        attempt_id=entry["attempt_id"],
        agent_instance_id=entry["agent_instance_id"],
        agent_role=entry["agent_role"],
        shipper_poll_interval_s=0.05,
        shipper_retry_delays_s=(0.05,),
    )
    try:
        addon.record_http_flow(make_flow(path, body))
        assert addon._shipper.flush(timeout_s=5.0)
    finally:
        addon.done()
`;
        const stage2Proc = spawn("python3", ["-c", pyStage2, JSON.stringify(stage2Cfg)], {
          stdio: ["ignore", "pipe", "pipe"],
        });
        let stage2Stderr = "";
        stage2Proc.stderr.on("data", (chunk: Buffer) => { stage2Stderr += chunk.toString("utf8"); });
        const stage2Code = await new Promise<number | null>((resolve, reject) => {
          stage2Proc.on("error", reject);
          stage2Proc.on("close", resolve);
        });
        assert.equal(stage2Code, 0, `Python stage2 addon failed (code=${stage2Code}):\n${stage2Stderr}`);
        await closeTrafficAuditAttempt(p15Job1, p15AttRetry);
        await closeTrafficAuditAttempt(p15Job2, p15AttUnknown);

        // Assert (1): Persisted record opens with the EXACT SAME ID across Task, Project, Global, Detail, and Raw.
        const [taskView, projView, globalView] = await Promise.all([
          app.inject({ method: "GET", url: `/canvases/${p15Canvas}/traffic?q=p15-target-check&search_in=url`, headers: { authorization: p15Token.header } }),
          app.inject({ method: "GET", url: `/projects/${p15Project}/traffic?q=p15-target-check&search_in=url`, headers: { authorization: p15Token.header } }),
          app.inject({ method: "GET", url: `/traffic-audit?project_ids=${p15Project}&q=p15-target-check&search_in=url`, headers: { authorization: adminTok.header } }),
        ]);
        assert.equal(taskView.statusCode, 200);
        assert.equal(projView.statusCode, 200);
        assert.equal(globalView.statusCode, 200);
        const canonicalId = String(taskView.json().items[0]?.id ?? "");
        assert.ok(canonicalId);
        assert.equal(projView.json().items[0]?.id, canonicalId);
        assert.equal(globalView.json().items[0]?.id, canonicalId);
        const singleDetail = await app.inject({ method: "GET", url: `/traffic-audit/${canonicalId}`, headers: { authorization: p15Token.header } });
        const singleRaw = await app.inject({ method: "GET", url: `/traffic-audit/${canonicalId}/raw`, headers: { authorization: p15Token.header } });
        assert.equal(singleDetail.statusCode, 200);
        assert.equal(singleDetail.json().id, canonicalId);
        assert.equal(singleRaw.statusCode, 200);
        assert.ok(Buffer.from(singleRaw.json().payload.response.body_base64, "base64").toString("utf8").includes("/p15-target-check"));

        // Assert (2): Long connections (SSE & WS) persisted across sequential segments with intact payloads & shared stream_id.
        const finalSse = await app.inject({
          method: "GET",
          url: `/canvases/${p15Canvas}/traffic?attempt_id=${p15Att1}&protocol=sse&sort_dir=asc`,
          headers: { authorization: p15Token.header },
        });
        assert.equal(finalSse.statusCode, 200);
        assert.equal(finalSse.json().items.length, 2);
        const [sse0, sse1] = finalSse.json().items;
        assert.equal(sse0.summary.segment_index, 0);
        assert.equal(sse0.summary.segment_final, false);
        assert.equal(sse1.summary.segment_index, 1);
        assert.equal(sse1.summary.segment_final, true);
        assert.equal(sse1.summary.stream_id, sse0.summary.stream_id);
        const sseRaw0 = await app.inject({ method: "GET", url: `/traffic-audit/${sse0.id}/raw`, headers: { authorization: p15Token.header } });
        const sseRaw1 = await app.inject({ method: "GET", url: `/traffic-audit/${sse1.id}/raw`, headers: { authorization: p15Token.header } });
        const sseCombined = Buffer.from(sseRaw0.json().payload.response.body_base64, "base64").toString("utf8")
          + Buffer.from(sseRaw1.json().payload.response.body_base64, "base64").toString("utf8");
        assert.equal(sseCombined, "event: seg0\ndata: live-sse-segment-zero\n\ndata: tail-seg1\n\n");

        const finalWs = await app.inject({
          method: "GET",
          url: `/canvases/${p15Canvas}/traffic?attempt_id=${p15Att1}&protocol=wss&sort_dir=asc`,
          headers: { authorization: p15Token.header },
        });
        assert.equal(finalWs.statusCode, 200);
        assert.equal(finalWs.json().items.length, 2);
        const [ws0, ws1] = finalWs.json().items;
        assert.equal(ws0.summary.segment_index, 0);
        assert.equal(ws0.summary.segment_final, false);
        assert.equal(ws1.summary.segment_index, 1);
        assert.equal(ws1.summary.segment_final, true);
        assert.equal(ws1.summary.stream_id, ws0.summary.stream_id);
        const wsRaw0 = await app.inject({ method: "GET", url: `/traffic-audit/${ws0.id}/raw`, headers: { authorization: p15Token.header } });
        const wsRaw1 = await app.inject({ method: "GET", url: `/traffic-audit/${ws1.id}/raw`, headers: { authorization: p15Token.header } });
        const allWsFrames = [...wsRaw0.json().payload.ws_frames, ...wsRaw1.json().payload.ws_frames];
        assert.deepEqual(
          allWsFrames.map((f: { payload_base64: string }) => Buffer.from(f.payload_base64, "base64").toString("hex")),
          [Buffer.from("p15-ws-frame-0").toString("hex"), "deadbeef", Buffer.from("p15-ws-frame-2-tail").toString("hex")],
        );

        // Assert (3): Concurrent, retry, and unattributed records never mix.
        const [peerRes, retryRes, unknownRes] = await Promise.all([
          app.inject({ method: "GET", url: `/canvases/${p15Canvas}/traffic?attempt_id=${p15Att2}`, headers: { authorization: p15Token.header } }),
          app.inject({ method: "GET", url: `/canvases/${p15Canvas}/traffic?attempt_id=${p15AttRetry}`, headers: { authorization: p15Token.header } }),
          app.inject({ method: "GET", url: `/canvases/${p15Canvas}/traffic?attribution_status=unknown`, headers: { authorization: p15Token.header } }),
        ]);
        assert.deepEqual(peerRes.json().items.map((r: { path_query: string }) => r.path_query), ["/p15-concurrent-peer"]);
        assert.equal(peerRes.json().items[0].agent_instance_id, "verify:p15-concurrent");
        assert.deepEqual(retryRes.json().items.map((r: { path_query: string }) => r.path_query), ["/p15-retry-only"]);
        assert.equal(retryRes.json().items[0].agent_instance_id, "audit:p15-retry");
        assert.deepEqual(unknownRes.json().items.map((r: { path_query: string }) => r.path_query), ["/p15-unattributed-only"]);
        assert.equal(unknownRes.json().items[0].attempt_id, p15AttUnknown);
        assert.equal(unknownRes.json().items[0].agent_instance_id, null);

        // Assert (4): Platform control & model gateway NEVER enter target evidence views across Task/Project/Global.
        for (const targetUrl of [
          `/canvases/${p15Canvas}/traffic?in_scope_only=true`,
          `/projects/${p15Project}/traffic?in_scope_only=true`,
          `/canvases/${p15Canvas}/traffic?traffic_class=target`,
        ]) {
          const res = await app.inject({ method: "GET", url: targetUrl, headers: { authorization: p15Token.header } });
          assert.equal(res.statusCode, 200);
          const classes = res.json().items.map((r: { traffic_class: string }) => r.traffic_class);
          assert.ok(classes.length >= 6, `expected target records for ${targetUrl}`);
          assert.ok(classes.every((c: string) => c === "target"), `non-target traffic leaked into ${targetUrl}: ${classes}`);
        }
        const globalInScope = await app.inject({
          method: "GET",
          url: `/traffic-audit?project_ids=${p15Project}&in_scope_only=true`,
          headers: { authorization: adminTok.header },
        });
        assert.equal(globalInScope.statusCode, 200);
        assert.ok(globalInScope.json().items.every((r: { traffic_class: string }) => r.traffic_class === "target"));
        const controlOnly = await app.inject({
          method: "GET",
          url: `/canvases/${p15Canvas}/traffic?traffic_class=platform_control`,
          headers: { authorization: p15Token.header },
        });
        assert.equal(controlOnly.json().total, 1);
        assert.equal(controlOnly.json().items[0].target_host, "scheduler.internal");

        // Assert (5): Internal ingest loop-protection & archive scanner checks (raw text + decoded Base64 payloads)
        // confirm ingest tokens and the synthetic placeholder header are not archived in DB, BlobStore, or addon files.
        const forbiddenSecrets = [tok1, tok2, tokRetry, tokUnknown, p15ProviderSecret];
        const containsSecretInDecodedArchive = (rawContent: string, secret: string): boolean => {
          const b64Secret = Buffer.from(secret, "utf8").toString("base64");
          if (rawContent.includes(secret) || rawContent.includes(b64Secret)) return true;
          const inspectPayload = (obj: unknown): boolean => {
            if (!obj || typeof obj !== "object") return false;
            const rec = obj as Record<string, unknown>;
            for (const key of ["body_base64", "payload_base64"]) {
              if (typeof rec[key] === "string") {
                const decoded = Buffer.from(rec[key] as string, "base64").toString("utf8");
                if (decoded.includes(secret)) return true;
              }
            }
            for (const val of Object.values(rec)) {
              if (Array.isArray(val) && val.some((item) => inspectPayload(item))) return true;
              if (val && typeof val === "object" && inspectPayload(val)) return true;
            }
            return false;
          };
          for (const line of rawContent.split(/\r?\n/u)) {
            const trimmed = line.trim();
            if (!trimmed.startsWith("{")) continue;
            try {
              if (inspectPayload(JSON.parse(trimmed))) return true;
            } catch {
              // Non-JSON lines already checked by raw/base64 substring scans above.
            }
          }
          return false;
        };
        // Self-check: prove the archive scanner catches a Base64-encoded secret inside body_base64.
        assert.equal(
          containsSecretInDecodedArchive(
            JSON.stringify({ request: { body_base64: Buffer.from(`x=${p15ProviderSecret}`).toString("base64") } }),
            p15ProviderSecret,
          ),
          true,
          "decoded archive scanner must detect Base64-encoded secrets",
        );

        const dbDump = JSON.stringify({
          records: await sql`SELECT * FROM traffic_evidence_records WHERE project_id = ${p15Project}`,
          sessions: await sql`SELECT * FROM traffic_capture_sessions WHERE project_id = ${p15Project}`,
          jobs: await sql`SELECT id, agent_snapshot_json FROM jobs WHERE project_id = ${p15Project}`,
          audit_logs: await sql`SELECT id, action, resource_type, resource_id, before_json, after_json FROM audit_logs WHERE project_id = ${p15Project}`,
        });
        for (const secret of forbiddenSecrets) {
          assert.equal(containsSecretInDecodedArchive(dbDump, secret), false, `secret leaked into PostgreSQL rows: ${secret.slice(0, 12)}`);
        }
        // Also verify sidecar ingest.json files themselves NEVER receive the long-term provider secret.
        for (const cfgFile of ["ingest1.json", "ingest2.json"]) {
          const cfgText = await readFile(path.join(p15AddonWorkDir, cfgFile), "utf8");
          assert.equal(cfgText.includes(p15ProviderSecret), false, `provider secret leaked into sidecar ${cfgFile}`);
        }
        const scanDirForSecrets = async (dir: string): Promise<void> => {
          for (const entry of await readdir(dir, { withFileTypes: true })) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) {
              await scanDirForSecrets(full);
            } else {
              // Skip the synthetic sidecar config files themselves (ingest1.json/ingest2.json are 0600 sidecar auth inputs, not archives).
              if (entry.name === "ingest1.json" || entry.name === "ingest2.json") continue;
              const content = await readFile(full, "utf8");
              for (const secret of forbiddenSecrets) {
                assert.equal(
                  containsSecretInDecodedArchive(content, secret),
                  false,
                  `secret leaked into archive file (raw or decoded Base64): ${full}`,
                );
              }
            }
          }
        };
        await scanDirForSecrets(blobDir);
        await scanDirForSecrets(p15AddonWorkDir);
      } finally {
        await new Promise<void>((resolve) => mockUpstreamLlm.close(() => resolve()));
        await rm(p15AddonWorkDir, { recursive: true, force: true });
      }

      // Step 14: Stable keyset cursor pagination on real PostgreSQL across inter-page deletions & insertions
      // (including records sharing the same millisecond with distinct microseconds).
      const cursorAtt = randomUUID();
      await sql`
        UPDATE job_attempts SET status = 'succeeded', phase = 'terminal'
        WHERE id = ${quotaAtt}`;
      await sql`
        INSERT INTO job_attempts (id, job_id, attempt_no, status, phase)
        VALUES (${cursorAtt}, ${jobA1}, 102, 'active', 'agent.ready')`;
      const cursorSpecs: Array<{ seq: number; observedUs: string }> = [
        { seq: 1, observedUs: "2026-12-14T11:00:01.000000Z" },
        { seq: 2, observedUs: "2026-12-14T11:00:02.000000Z" },
        { seq: 3, observedUs: "2026-12-14T11:00:03.123100Z" },
        { seq: 4, observedUs: "2026-12-14T11:00:03.123456Z" },
        { seq: 5, observedUs: "2026-12-14T11:00:05.000000Z" },
        { seq: 6, observedUs: "2026-12-14T11:00:06.000000Z" },
      ];
      const insertedBySeq = new Map<number, string>();
      for (const spec of cursorSpecs) {
        const [inserted] = await sql<{ id: string }[]>`
          INSERT INTO traffic_evidence_records (
            project_id, canvas_id, job_id, attempt_id, seq,
            agent_instance_id, agent_role, attribution_status,
            traffic_class, protocol, capture_status, method, scheme,
            target_host, target_port, path_query, status_code,
            observed_at, expires_at
          ) VALUES (
            ${projectA}, ${canvasA1}, ${jobA1}, ${cursorAtt}, ${spec.seq},
            'audit:cursor', 'audit', 'verified',
            'target', 'https', 'complete', 'GET', 'https',
            'cursor.lab.internal', 443, ${`/cursor/${spec.seq}`}, 200,
            ${spec.observedUs}::timestamptz, '2027-01-01T00:00:00Z'::timestamptz
          ) RETURNING id`;
        insertedBySeq.set(spec.seq, String(inserted.id));
      }

      // Page 1 (desc, limit 3) -> [6, 5, 4] (seq 4 ends at .123456Z, same ms as seq 3's .123100Z)
      const cursorPage1Res = await app.inject({
        method: "GET",
        url: `/canvases/${canvasA1}/traffic?attempt_id=${cursorAtt}&limit=3&sort_dir=desc`,
        headers: { authorization: tokenA.header },
      });
      assert.equal(cursorPage1Res.statusCode, 200, cursorPage1Res.payload);
      const cursorPage1 = cursorPage1Res.json();
      assert.deepEqual(cursorPage1.items.map((r: { seq: number }) => r.seq), [6, 5, 4]);
      assert.equal(cursorPage1.has_more, true);
      assert.equal(typeof cursorPage1.next_cursor, "string");
      assert.equal(cursorPage1.total, 6);

      // Mutate live table between page 1 and page 2: delete seq 5 & 6 and insert newer seq 7.
      await sql`DELETE FROM traffic_evidence_records WHERE id = ANY(${[insertedBySeq.get(5)!, insertedBySeq.get(6)!]}::uuid[])`;
      await sql`
        INSERT INTO traffic_evidence_records (
          project_id, canvas_id, job_id, attempt_id, seq,
          agent_instance_id, agent_role, attribution_status,
          traffic_class, protocol, capture_status, method, scheme,
          target_host, target_port, path_query, status_code,
          observed_at, expires_at
        ) VALUES (
          ${projectA}, ${canvasA1}, ${jobA1}, ${cursorAtt}, 7,
          'audit:cursor', 'audit', 'verified',
          'target', 'https', 'complete', 'GET', 'https',
          'cursor.lab.internal', 443, '/cursor/7', 200,
          '2026-12-14T11:00:07.000000Z'::timestamptz, '2027-01-01T00:00:00Z'::timestamptz
        )`;

      // Page 2 with cursor must start at seq 3 (.123100Z) without skipping or duplicating any row.
      const cursorPage2Res = await app.inject({
        method: "GET",
        url: `/canvases/${canvasA1}/traffic?attempt_id=${cursorAtt}&limit=3&sort_dir=desc&cursor=${encodeURIComponent(cursorPage1.next_cursor)}`,
        headers: { authorization: tokenA.header },
      });
      assert.equal(cursorPage2Res.statusCode, 200, cursorPage2Res.payload);
      const cursorPage2 = cursorPage2Res.json();
      assert.deepEqual(cursorPage2.items.map((r: { seq: number }) => r.seq), [3, 2, 1]);
      assert.equal(cursorPage2.has_more, false);
      assert.equal(cursorPage2.next_cursor, null);
      assert.equal(cursorPage2.total, 5);

      // Fail-closed cursor errors: sort_dir mismatch, malformed cursor, and cursor+offset combination -> 400 INVALID_CURSOR.
      const mismatchCursorRes = await app.inject({
        method: "GET",
        url: `/canvases/${canvasA1}/traffic?attempt_id=${cursorAtt}&limit=3&sort_dir=asc&cursor=${encodeURIComponent(cursorPage1.next_cursor)}`,
        headers: { authorization: tokenA.header },
      });
      assert.equal(mismatchCursorRes.statusCode, 400);
      assert.equal(mismatchCursorRes.json().error_code, "INVALID_CURSOR");

      const badCursorRes = await app.inject({
        method: "GET",
        url: `/canvases/${canvasA1}/traffic?attempt_id=${cursorAtt}&cursor=bad!cursor`,
        headers: { authorization: tokenA.header },
      });
      assert.equal(badCursorRes.statusCode, 400);
      assert.equal(badCursorRes.json().error_code, "INVALID_CURSOR");

      const mixedCursorOffsetRes = await app.inject({
        method: "GET",
        url: `/canvases/${canvasA1}/traffic?attempt_id=${cursorAtt}&offset=1&cursor=${encodeURIComponent(cursorPage1.next_cursor)}`,
        headers: { authorization: tokenA.header },
      });
      assert.equal(mixedCursorOffsetRes.statusCode, 400);
      assert.equal(mixedCursorOffsetRes.json().error_code, "INVALID_CURSOR");

      // Target TLS handshake reset (interrupted, 0 drops, not truncated) keeps the zero-drop session complete/observed;
      // a 7 MiB raw (~9.4 MiB base64 JSON) response ingests intact under the 24 MiB ceiling.
      const interruptedAtt = randomUUID();
      await sql`UPDATE job_attempts SET status = 'succeeded', phase = 'terminal' WHERE id = ${cursorAtt}`;
      await sql`INSERT INTO job_attempts (id, job_id, attempt_no, status, phase) VALUES (${interruptedAtt}, ${jobA1}, 103, 'active', 'agent.ready')`;
      await openTrafficCaptureSession({ projectId: projectA, canvasId: canvasA1, jobId: jobA1, attemptId: interruptedAtt, agentInstanceId: "audit:tls-reset", agentRole: "explore", captureMode: "mitmproxy_transparent", decryptionAuthorized: true }, sql);
      const { token: interruptedToken } = issueTrafficAuditIngestToken({ projectId: projectA, canvasId: canvasA1, jobId: jobA1, attemptId: interruptedAtt, agentInstanceId: "audit:tls-reset", agentRole: "explore", maxBytes: 64 * 1024 * 1024 });
      const largeBundleB64 = Buffer.alloc(7 * 1024 * 1024, 0x42).toString("base64");
      const interruptedIngestRes = await app.inject({
        method: "POST", url: `/internal/traffic-audit/v1/attempts/${interruptedAtt}/ingest`, headers: { authorization: `Bearer ${interruptedToken}` },
        payload: {
          records: [
            { seq: 0, agent_instance_id: "audit:tls-reset", agent_role: "explore", traffic_class: "target", protocol: "https", capture_status: "interrupted", visibility_reason: "tls_handshake_failed:curl: (35) SSL_ERROR_SYSCALL", method: "GET", scheme: "https", target_host: "reset.lab.internal", target_port: 443, path_query: "/config.json", status_code: null, observed_at: "2026-12-16T12:03:00.000Z", raw_payload: { kind: "https", request: { method: "GET", url: "https://reset.lab.internal/config.json", headers: [], body_base64: "" }, response: null } },
            { seq: 1, agent_instance_id: "audit:tls-reset", agent_role: "explore", traffic_class: "target", protocol: "https", capture_status: "complete", visibility_reason: null, method: "GET", scheme: "https", target_host: "bundle.lab.internal", target_port: 443, path_query: "/vendors.js.map", status_code: 200, observed_at: "2026-12-16T12:03:05.000Z", raw_payload: { kind: "https", request: { method: "GET", url: "https://bundle.lab.internal/vendors.js.map", headers: [], body_base64: "" }, response: { status_code: 200, headers: [["Content-Type", "application/json"]], body_base64: largeBundleB64 } } },
          ],
        },
      });
      assert.equal(interruptedIngestRes.statusCode, 200, interruptedIngestRes.payload);
      assert.equal(interruptedIngestRes.json().ingested, 2);
      await closeTrafficAuditAttempt(jobA1, interruptedAtt);
      const interruptedQueryRes = await app.inject({ method: "GET", url: `/canvases/${canvasA1}/traffic?attempt_id=${interruptedAtt}`, headers: { authorization: tokenA.header } });
      assert.equal(interruptedQueryRes.statusCode, 200, interruptedQueryRes.payload);
      const interruptedQuery = interruptedQueryRes.json();
      assert.equal(interruptedQuery.capture_state, "observed");
      assert.equal(interruptedQuery.sessions[0].status, "complete");
      assert.equal(interruptedQuery.sessions[0].records_dropped, 0);
      const bySeqInt = new Map<number, { capture_status: string; has_raw_payload: boolean }>(interruptedQuery.items.map((i: { seq: number; capture_status: string; has_raw_payload: boolean }) => [i.seq, i]));
      assert.equal(bySeqInt.get(0)?.capture_status, "interrupted");
      assert.equal(bySeqInt.get(1)?.capture_status, "complete");
      assert.equal(bySeqInt.get(1)?.has_raw_payload, true);
    } finally {
      targetServer.close();
      if (closeApp) await closeApp();
      if (endSql) await endSql();
      if (databaseCreated) await admin.unsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
      await admin.end({ timeout: 5 });
      await rm(blobDir, { recursive: true, force: true });
    }
  });
}
