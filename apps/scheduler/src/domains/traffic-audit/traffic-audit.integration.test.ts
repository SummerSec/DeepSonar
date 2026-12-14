import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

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

      // 1. Fail-closed boundary & creation-time explicit authorization (#1484 / #1567):
      // 1a. Pre-existing project without policy row stays fail-closed even when allowEgress=true.
      const legacyDefaultGet = await app.inject({
        method: "GET",
        url: `/projects/${projectA}/traffic-audit-policy`,
        headers: { authorization: tokenA.header },
      });
      assert.equal(legacyDefaultGet.statusCode, 200);
      assert.equal(legacyDefaultGet.json().enabled, false);
      assert.equal(legacyDefaultGet.json().allow_tls_decryption, false);
      const legacyFrozenEgress = await freezeTrafficAuditPolicyForProject(projectA, true, sql);
      assert.equal(legacyFrozenEgress.enabled, false);
      assert.equal(legacyFrozenEgress.allow_tls_decryption, false);

      // 1b. New project created via POST /projects without traffic_audit stays fail-closed (no policy row)
      // and records server-observed omission instead of mislabeling omission as authorization.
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
      assert.equal(plainCreateAfter.traffic_audit_basis, "omitted_fail_closed");
      assert.deepEqual(plainCreateAfter.traffic_audit, { enabled: false, allow_tls_decryption: false });
      const plainFrozen = await freezeTrafficAuditPolicyForProject(plainProjectId, true, sql);
      assert.equal(plainFrozen.enabled, false);
      assert.equal(plainFrozen.allow_tls_decryption, false);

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
