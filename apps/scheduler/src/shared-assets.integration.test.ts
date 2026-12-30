import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import postgres from "postgres";

const testDatabaseUrl = process.env.TEST_DATABASE_URL?.trim();

if (!testDatabaseUrl) {
  test("shared asset integration requires TEST_DATABASE_URL", { skip: "TEST_DATABASE_URL is not set" }, () => {});
} else {
  test("shared assets enforce scope, immutable versions, CAS, audit, and frozen Job references", async (t) => {
    const adminUrl = new URL(testDatabaseUrl); adminUrl.pathname = "/postgres"; adminUrl.search = "";
    const admin = postgres(adminUrl.toString(), { max: 1 });
    const databaseName = `deepsonar_shared_assets_${process.pid}_${Date.now()}_${randomUUID().slice(0, 8)}`;
    const targetUrl = new URL(testDatabaseUrl); targetUrl.pathname = `/${databaseName}`; targetUrl.search = "";
    const blobDir = path.resolve(process.cwd(), `data/shared-assets-test-${process.pid}-${Date.now()}`);
    let databaseCreated = false;
    let closeApp: (() => Promise<unknown>) | null = null;
    let endSql: (() => Promise<unknown>) | null = null;
    try {
      await admin.unsafe(`CREATE DATABASE "${databaseName}"`); databaseCreated = true;
      process.env.DATABASE_URL = targetUrl.toString();
      process.env.BLOB_DIR = blobDir;
      process.env.BLOB_STORE = "fs";
      process.env.DEEPSONAR_AUTH_REQUIRED = "true";
      process.env.DEEPSONAR_ADMIN_TOKEN = "issue41-admin";
      process.env.AGENT_MODE = "fake";
      const [{ default: Fastify }, websocketModule, dbModule, routesModule, authModule, sharedModule, coreModule, blobStoreModule] = await Promise.all([
        import("fastify"), import("@fastify/websocket"), import("./db.js"), import("./routes.js"), import("./auth.js"), import("./domains/shared-assets/index.js"), import("./core.js"), import("./blob-store/index.js"),
      ]);
      blobStoreModule.resetSharedAssetBlobStoreForTests();
      const { sql, migrate } = dbModule; endSql = () => sql.end({ timeout: 5 });
      await migrate();
      const app = Fastify({ logger: false });
      app.addHook("onRequest", authModule.authHook);
      await app.register(websocketModule.default); routesModule.registerRoutes(app); await app.ready(); closeApp = () => app.close();

      const projectId = randomUUID(), otherProjectId = randomUUID();
      const canvasId = randomUUID(), otherCanvasId = randomUUID(), jobId = randomUUID(), agentJobId = randomUUID(), findingId = randomUUID();
      await sql`INSERT INTO projects (id,name) VALUES (${projectId}, 'assets'), (${otherProjectId}, 'other')`;
      await sql`INSERT INTO canvases (id,project_id,title,target_json) VALUES (${canvasId},${projectId},'assets',${sql.json({ network_policy: { allow_egress: false } })}),(${otherCanvasId},${otherProjectId},'other',${sql.json({})})`;
      await sql`INSERT INTO jobs (id,project_id,canvas_id,type,status,agent_snapshot_json) VALUES
        (${jobId},${projectId},${canvasId},'audit','succeeded',${sql.json({})}),
        (${agentJobId},${projectId},${canvasId},'audit','running',${sql.json({})})`;
      await sql`UPDATE jobs SET sandbox_id=${"issue41-agent-sandbox"}, lease_expires_at=now() + interval '10 minutes' WHERE id=${agentJobId}`;
      const agentIdentity = { attemptId: randomUUID(), sandboxId: "issue41-agent-sandbox" };
      await sql`INSERT INTO job_attempts(id,job_id,attempt_no,status,phase)
        VALUES(${agentIdentity.attemptId},${agentJobId},1,'active','agent.ready')`;
      await sql`INSERT INTO findings (id,project_id,job_id,fingerprint,title) VALUES (${findingId},${projectId},${jobId},'asset-finding','Asset finding')`;

      const token = authModule.generateToken();
      await sql`INSERT INTO api_tokens (name,project_id,token_prefix,token_hash,scopes) VALUES ('assets-project',${projectId},${token.prefix},${token.hash},${["assets:read","assets:write"]})`;
      const headers = { authorization: `Bearer ${token.plaintext}`, "content-type": "application/octet-stream", "x-asset-key": "scripts/reproduce.sh", "x-asset-content-type": "text/plain", "x-asset-labels": JSON.stringify({ kind: "script" }) };
      const firstBytes = Buffer.from("#!/bin/sh\necho first\n");
      const upload = await app.inject({ method: "POST", url: `/projects/${projectId}/shared-assets`, headers, payload: firstBytes });
      assert.equal(upload.statusCode, 201, upload.payload);
      const first = upload.json() as { id: string; version_id: string; content_sha256: string };
      assert.equal(first.content_sha256, createHash("sha256").update(firstBytes).digest("hex"));
      // #1144：同一作用域内「文件又当目录」在发布期就被拒绝，并具名两个冲突键。
      const childConflict = await app.inject({ method: "POST", url: `/projects/${projectId}/shared-assets`, headers: { ...headers, "x-asset-key": "scripts/reproduce.sh/nested/child.csv" }, payload: Buffer.from("child") });
      assert.equal(childConflict.statusCode, 409, childConflict.payload);
      assert.match(String(childConflict.json().error), /shared_asset_path_conflict/);
      assert.match(String(childConflict.json().error), /scripts\/reproduce\.sh/);
      assert.match(String(childConflict.json().error), /scripts\/reproduce\.sh\/nested\/child\.csv/);
      const parentTarget = await app.inject({ method: "POST", url: `/projects/${projectId}/shared-assets`, headers: { ...headers, "x-asset-key": "tree/leaf.md" }, payload: Buffer.from("leaf") });
      assert.equal(parentTarget.statusCode, 201, parentTarget.payload);
      const parentConflict = await app.inject({ method: "POST", url: `/projects/${projectId}/shared-assets`, headers: { ...headers, "x-asset-key": "tree" }, payload: Buffer.from("tree") });
      assert.equal(parentConflict.statusCode, 409, parentConflict.payload);
      assert.match(String(parentConflict.json().error), /shared_asset_path_conflict/);
      assert.match(String(parentConflict.json().error), /tree\/leaf\.md/);
      assert.equal((await app.inject({ method: "POST", url: `/projects/${projectId}/shared-assets`, headers, payload: firstBytes })).statusCode, 409);
      const invalidBody = await app.inject({ method: "POST", url: `/projects/${projectId}/shared-assets`, headers: { ...headers, "content-type": "application/json", "x-asset-key": "docs/not-binary.json" }, payload: { injected: true } });
      assert.equal(invalidBody.statusCode, 400, invalidBody.payload);
      assert.equal(invalidBody.json().error, "asset_upload_body_required");

      const findingUpload = await app.inject({ method: "POST", url: `/findings/${findingId}/shared-assets`, headers: { ...headers, "x-asset-key": "poc/request.txt" }, payload: Buffer.from("GET /private") });
      assert.equal(findingUpload.statusCode, 201, findingUpload.payload);
      const findingVersionId = (findingUpload.json() as { version_id: string }).version_id;
      assert.equal((await app.inject({ method: "GET", url: `/findings/${findingId}/shared-assets`, headers: { authorization: `Bearer ${token.plaintext}` } })).json().items.length, 1);
      // Finding 与 project 是不同挂载命名空间：同名前缀不构成冲突。
      const crossNamespace = await app.inject({ method: "POST", url: `/projects/${projectId}/shared-assets`, headers: { ...headers, "x-asset-key": "poc/request.txt/child.txt" }, payload: Buffer.from("project child") });
      assert.equal(crossNamespace.statusCode, 201, crossNamespace.payload);

      const platformUpload = await app.inject({ method: "POST", url: "/platform/shared-assets", headers: { authorization: "Bearer issue41-admin", "content-type": "application/octet-stream", "x-asset-key": "docs/baseline.md", "x-asset-content-type": "text/markdown" }, payload: Buffer.from("baseline") });
      assert.equal(platformUpload.statusCode, 201, platformUpload.payload);
      await t.test("平台文件策略未设置及多次保存后，读写均返回整数修订号", async () => {
        const url = `/projects/${projectId}/shared-assets/policy`;
        const auth = { authorization: headers.authorization };
        const read = async () => {
          const response = await app.inject({ method: "GET", url, headers: auth });
          assert.equal(response.statusCode, 200, response.payload);
          return response.json();
        };
        const projectFile = async () => {
          const page = await app.inject({ method: "GET", url: `/projects/${projectId}/shared-assets?query=tree%2Fleaf.md`, headers: auth });
          assert.equal(page.statusCode, 200, page.payload);
          assert.equal(page.json().items[0].version_id, parentTarget.json().version_id);
          return page.json().items[0].classification;
        };
        assert.deepEqual(await read(), {
          project_id: projectId,
          platform_enabled: false,
          retention_enabled: true,
          retention_days: 90,
          canvas_artifact_retention_days: 7,
          archived_purge_days: 30,
          retention_action: "archive",
          revision: 0,
        });
        const original = await projectFile();
        assert.equal(original.pending, false);
        for (const [index, enabled] of [true, false, true].entries()) {
          const response = await app.inject({ method: "PATCH", url, headers: auth, payload: { platform_enabled: enabled } });
          assert.equal(response.statusCode, 200, response.payload);
          const saved = response.json();
          assert.equal(saved.revision, index + 1);
          assert.equal(saved.platform_enabled, enabled);
          assert.equal(saved.project_id, projectId);
          assert.deepEqual(await read(), saved);
          assert.deepEqual(await projectFile(), original, "平台文件设置不得影响项目文件分类");
        }
      });
      await coreModule.assertJobCanPublishSharedAsset(agentJobId, "issue41-agent-sandbox");

      const relatedJob = await coreModule.createJob({
        projectId,
        canvasId,
        type: "audit",
        payload: { related_finding_ids: [findingId] },
      });
      assert.ok(relatedJob.job);
      const relatedRefs = await sql`SELECT version_id FROM job_shared_asset_versions WHERE job_id=${relatedJob.job.id as string}`;
      assert.ok(relatedRefs.some((row) => row.version_id === findingVersionId));

      await assert.rejects(
        sharedModule.createSharedAsset({ scope: "project", projectId, key: "scripts/reproduce.sh", contentType: "text/plain", bytes: Buffer.from("poison"), origin: "agent", actor: `job:${agentJobId}`, jobId: agentJobId, ...agentIdentity }),
        /immutable_asset_key_exists/,
      );
      const agentFirst = await sharedModule.createSharedAsset({ scope: "project", projectId, key: "dist/build.jar", contentType: "application/java-archive", bytes: Buffer.from("agent-v1"), origin: "agent", actor: `job:${agentJobId}`, jobId: agentJobId, ...agentIdentity });
      await assert.rejects(
        sharedModule.createSharedAsset({ scope: "project", projectId, key: "dist/build.jar/nested.bin", contentType: "application/octet-stream", bytes: Buffer.from("nested"), origin: "agent", actor: `job:${agentJobId}`, jobId: agentJobId, ...agentIdentity }),
        /shared_asset_path_conflict/,
      );

      const frozen = await sharedModule.resolveSharedAssetSelection(sql, projectId, [findingId]);
      assert.deepEqual(new Set(frozen.assets.map((asset) => asset.scope)), new Set(["platform", "project", "finding"]));
      assert.ok(frozen.assets.every((asset) => !asset.mount_path.includes("..")));
      assert.deepEqual(frozen.assets.find((asset) => asset.key === "scripts/reproduce.sh")?.labels, { kind: "script" });
      const frozenSnapshot = JSON.parse(JSON.stringify({ shared_assets_revision: frozen.revision, shared_assets: frozen.assets }));
      const [frozenJob] = await sql`INSERT INTO jobs (project_id,canvas_id,finding_id,type,status,agent_snapshot_json) VALUES (${projectId},${canvasId},${findingId},'test','pending',${sql.json(frozenSnapshot)}) RETURNING id`;
      await sharedModule.recordJobSharedAssets(sql, frozenJob.id as string, frozen.assets);

      const second = await sharedModule.createSharedAsset({ scope: "project", projectId, key: "dist/build.jar", contentType: "application/java-archive", bytes: Buffer.from("agent-v2"), origin: "agent", actor: `job:${agentJobId}`, jobId: agentJobId, ...agentIdentity });
      assert.equal(second.current_version, 2);
      const duplicate = await sharedModule.createSharedAsset({ scope: "project", projectId, key: "dist/build.jar", contentType: "application/java-archive", bytes: Buffer.from("agent-v2"), origin: "agent", actor: `job:${agentJobId}`, jobId: agentJobId, ...agentIdentity });
      assert.equal(duplicate.current_version, 2);
      assert.equal(duplicate.version_id, second.version_id);
      assert.equal(duplicate.content_sha256, second.content_sha256);
      assert.equal((await sql`SELECT count(*)::int AS count FROM shared_asset_versions WHERE asset_id=${second.id as string}`)[0].count, 2);
      await assert.rejects(
        sharedModule.createSharedAsset({ scope: "project", projectId, key: "dist/build.jar", contentType: "application/java-archive", bytes: Buffer.from("agent-v1"), origin: "agent", actor: `job:${agentJobId}`, jobId: agentJobId, ...agentIdentity }),
        /asset_content_version_exists/,
      );
      assert.equal((await sql`SELECT count(*)::int AS count FROM shared_asset_versions WHERE asset_id=${second.id as string}`)[0].count, 2);
      assert.equal(Number((await sql`SELECT current_version FROM shared_assets WHERE id=${second.id as string}`)[0].current_version), 2);
      const frozenRefs = await sql`SELECT version_id,content_sha256 FROM job_shared_asset_versions WHERE job_id=${frozenJob.id as string}`;
      assert.ok(frozenRefs.some((row) => row.version_id === first.version_id));
      assert.ok(frozenRefs.some((row) => row.version_id === agentFirst.version_id));
      assert.ok(!frozenRefs.some((row) => row.version_id === second.version_id));
      const [blob] = await sql`SELECT blob_uri FROM shared_asset_blobs WHERE content_sha256=${first.content_sha256}`;
      assert.deepEqual(await sharedModule.readSharedAssetBlob(String(blob.blob_uri)), firstBytes);
      const audits = await sql`SELECT action FROM audit_logs WHERE action IN ('shared_asset.upload','shared_asset.publish') ORDER BY action`;
      assert.deepEqual(new Set(audits.map((row) => row.action)), new Set(["shared_asset.publish", "shared_asset.upload"]));

      const store = blobStoreModule.getSharedAssetBlobStore();
      const raceInput = { scope: "project" as const, projectId, key: "race/identity.txt", contentType: "text/plain",
        bytes: Buffer.from("identity race"), origin: "agent" as const, actor: `job:${agentJobId}`, jobId: agentJobId, ...agentIdentity };
      const wrapStore = (exists: typeof store.exists) => blobStoreModule.setSharedAssetBlobStoreForTests({
        kind: store.kind, exists, put: store.put.bind(store), get: store.get.bind(store), materializeLocal: store.materializeLocal.bind(store),
      });
      // Pause at the second CAS existence check, inside the publication transaction.
      let entered!: () => void, release!: () => void;
      const inTransaction = new Promise<void>(resolve => { entered = resolve; });
      const continueCommit = new Promise<void>(resolve => { release = resolve; });
      let checks = 0;
      wrapStore(async key => { const exists = await store.exists(key); if (++checks === 2) { entered(); await continueCommit; } return exists; });
      const held = sharedModule.createSharedAsset({ ...raceInput, key: "race/locks.txt" });
      const heldResult = held.then(value => ({ value }), error => ({ error }));
      try {
        await Promise.race([inTransaction, heldResult.then(result => {
          if ("error" in result) throw result.error;
          throw new Error("publication committed before reaching the transactional lock probe");
        })]);
        const locked = (error: unknown) => (error as { code?: string }).code === "55P03";
        await assert.rejects(sql.begin(async tx => { await tx`SELECT id FROM canvases WHERE id=${canvasId} FOR UPDATE NOWAIT`; }), locked);
        await assert.rejects(sql.begin(async tx => { await tx`SELECT id FROM jobs WHERE id=${agentJobId} FOR UPDATE NOWAIT`; }), locked);
        await assert.rejects(sql.begin(async tx => { await tx`SELECT id FROM job_attempts WHERE id=${agentIdentity.attemptId} FOR UPDATE NOWAIT`; }), locked);
      } finally { release(); blobStoreModule.setSharedAssetBlobStoreForTests(store); }
      const committed = await heldResult;
      if ("error" in committed) throw committed.error;
      assert.ok(committed.value.version_id);

      // Change identity after the executor's preflight but before the DB fence.
      const rejectIdentityChange = async (change: () => Promise<void>, expected: RegExp) => {
        await coreModule.assertJobCanPublishSharedAsset(agentJobId, agentIdentity.sandboxId);
        let changed = false;
        wrapStore(async key => { const exists = await store.exists(key); if (!changed) { changed = true; await change(); } return exists; });
        try { await assert.rejects(sharedModule.createSharedAsset(raceInput), expected); }
        finally { blobStoreModule.setSharedAssetBlobStoreForTests(store); }
        assert.equal((await sql`SELECT id FROM shared_assets WHERE project_id=${projectId} AND logical_key=${raceInput.key}`).length, 0);
      };
      try {
        await rejectIdentityChange(async () => { await sql`UPDATE jobs SET sandbox_id='replacement-sandbox' WHERE id=${agentJobId}`; }, /shared_asset_publish_job_not_running/);
      } finally { await sql`UPDATE jobs SET sandbox_id=${agentIdentity.sandboxId} WHERE id=${agentJobId}`; }
      await rejectIdentityChange(async () => {
        await sql.begin(async tx => {
          await tx`SELECT id FROM canvases WHERE id=${canvasId} FOR UPDATE`;
          await tx`SELECT id FROM jobs WHERE id=${agentJobId} FOR UPDATE`;
          await tx`UPDATE job_attempts SET status='interrupted' WHERE id=${agentIdentity.attemptId}`;
          await tx`INSERT INTO job_attempts(job_id,attempt_no,status,phase) VALUES(${agentJobId},2,'active','agent.ready')`;
        });
      }, /shared_asset_publish_attempt_changed/);

      await sql`UPDATE jobs SET status='succeeded', finished_at=now(), lease_expires_at=NULL WHERE id=${agentJobId}`;
      await assert.rejects(
        sharedModule.createSharedAsset({ scope: "project", projectId, key: "dist/late.jar", contentType: "application/java-archive", bytes: Buffer.from("late"), origin: "agent", actor: `job:${agentJobId}`, jobId: agentJobId, ...agentIdentity }),
        /shared_asset_publish_job_not_running/,
      );

      await t.test("目录按版本分类、补算、更正、跨领域筛选与上传新版本", async () => {
        // 目录分类只属于当前文件版本。主测试在后面才创建批量目录，此处可单独核实补算范围。
        const { backfillAssetClassifications } = await import("./domains/shared-assets/classification-backfill.js");
        const { ASSET_RULE_REVISION } = await import("./domains/shared-assets/recognition.js");
        const backfill = () => backfillAssetClassifications(new AbortController().signal);
        const auth = { authorization: headers.authorization };
        const owner = { authorization: "Bearer issue41-admin" };
        const directory = `/projects/${projectId}/shared-assets`;
        const apiDoc = Buffer.from(JSON.stringify({ openapi: "3.1.0", info: { title: "订单", version: "1" }, paths: {} }));
        const key = "资料/订单 100%.json";
        const uploadHeaders = { ...auth, "content-type": "application/octet-stream",
          "x-asset-key": encodeURIComponent(key), "x-asset-key-encoding": "percent" };
        const create = () => app.inject({ method: "POST", url: directory, headers: uploadHeaders, payload: apiDoc });
        const created = await create();
        assert.equal(created.statusCode, 201, created.payload);
        const file = created.json();
        assert.equal(file.logical_key, key);
        assert.deepEqual(file.classification.kinds, []);
        assert.deepEqual(file.classification.suggestions.kinds, ["api"]);
        assert.deepEqual(file.classification.domains, []);
        const duplicate = await create();
        assert.equal(duplicate.statusCode, 409);
        assert.equal(duplicate.json().asset_id, file.id);
        assert.equal(duplicate.json().current_version, 1);
        const itemUrl = `/shared-assets/${file.id}`;
        const guard = { expected_version: 1, expected_metadata_etag: file.metadata_etag };
        const patch = (body: object) => app.inject({ method: "PATCH", url: itemUrl, headers: auth, payload: { ...guard, ...body } });
        const correct = (revision: number, changes: object) => app.inject({
          method: "PATCH", url: itemUrl + "/classification", headers: auth,
          payload: { version_id: file.version_id, expected_classification_revision: revision, classification_changes: changes },
        });
        const filter = (query: string) => app.inject({ method: "GET", url: `${directory}?${query}`, headers: auth });
        const catalog = await filter("kinds=api&unclassified=domains&limit=1&match=suggested");
        assert.equal((await filter("kinds=api")).json().items.length, 0);
        assert.equal((await filter("match=suggested")).statusCode, 400);
        for (const invalidKey of ["%2Fdocs%2Forders", "docs%5Corders", "a%0Ab", "%xx"]) {
          assert.equal((await app.inject({ method: "POST", url: directory,
            headers: { ...uploadHeaders, "x-asset-key": invalidKey }, payload: apiDoc })).statusCode, 400);
        }
        const mobile = await app.inject({ method: "POST", url: directory,
          headers: { ...uploadHeaders, "x-asset-key": "mobile.xml" },
          payload: Buffer.from('<manifest xmlns:android="http://schemas.android.com/apk/res/android"><application/></manifest>') });
        const sample = mobile.json();
        assert.deepEqual(sample.classification.suggestions.domains, ["mobile"]);
        assert.deepEqual(sample.classification.domains, []);
        const exactMobile = (await filter("domains=mobile")).json();
        assert.equal(exactMobile.items.length, 0);
        assert.deepEqual(exactMobile.counts, { exact: 0, suggested: 1, pending: 0, domains: {}, kinds: {}, platforms: {} });
        assert.equal((await filter("query=mobile.xml&unclassified=domains")).json().items[0].id, sample.id);
        assert.equal((await filter("domains=mobile&match=suggested")).json().items[0].id, sample.id);
        const decision = (revision: number, add: string[], remove: string[]) => app.inject({
          method: "PATCH", url: `/shared-assets/${sample.id}/classification`, headers: auth, payload: {
            version_id: sample.version_id,
            expected_classification_revision: revision, classification_changes: { domains: { add, remove } },
          },
        });
        assert.equal((await decision(1, ["mobile"], [])).statusCode, 200);
        const acceptedMobile = (await filter("domains=mobile")).json();
        assert.equal(acceptedMobile.items[0].id, sample.id);
        assert.deepEqual(acceptedMobile.counts, { exact: 1, suggested: 0, pending: 0, domains: { mobile: 1 }, kinds: {}, platforms: {} });
        assert.equal((await filter("domains=mobile&match=suggested")).json().items.length, 0);
        assert.equal((await filter("query=mobile.xml&unclassified=domains")).json().items.length, 0);
        assert.equal((await decision(2, [], ["mobile"])).statusCode, 200);
        assert.equal((await filter("domains=mobile&match=suggested")).json().items.length, 0);
        assert.equal((await filter("domains=mobile")).json().items.length, 0);
        assert.equal(catalog.statusCode, 200, catalog.payload);
        assert.equal(catalog.json().items[0].version_id, file.version_id);
        assert.equal(catalog.json().items[0].classification.observations, undefined);
        assert.equal((await filter("domains=mobile&unclassified=domains")).statusCode, 400);
        assert.equal((await filter("platforms=unknown")).statusCode, 400);
        const detail = (await app.inject({ method: "GET", url: itemUrl, headers: auth })).json();
        assert.equal("content" in detail || "blob_uri" in detail, false);
        assert.equal(detail.classification.observations.evidence, "openapi");
        assert.equal(detail.version_id, file.version_id);
        type HydratedAssetRow = {
          version_id: string;
          classification: { domains: string[]; platforms: string[]; suggestions: { kinds: string[] } };
          initial_delivery: boolean;
          delivery_mode: string;
          selection_reason: string;
        };
        const snapshot = async () => {
          const result = await coreModule.createJob({ projectId, canvasId, type: "audit", payload: {} });
          assert.ok(result.job);
          const [row] = await sql`SELECT agent_snapshot_json,
            agent_snapshot_json->>'shared_assets_revision' AS revision FROM jobs WHERE id=${result.job.id as string}`;
          const files = (await sharedModule.hydrateSnapshotSharedAssets(
            sql,
            projectId,
            row.agent_snapshot_json as Record<string, unknown>,
          )) as unknown as HydratedAssetRow[];
          assert.ok(row.revision && files.some((r) => r.version_id === file.version_id));
          assert.ok(files.every((r) => !("blob_uri" in r) && "classification" in r && "initial_delivery" in r));
          return { jobId: result.job.id as string, files, revision: row.revision };
        };
        const beforeChanges = await snapshot();
        const beforeFileEntry = beforeChanges.files.find((r) => r.version_id === file.version_id);
        assert.ok(beforeFileEntry);
        assert.deepEqual(beforeFileEntry.classification.domains, []);
        assert.deepEqual(beforeFileEntry.classification.suggestions.kinds, ["api"]);
        // 阶段 C 正式语义：默认未传 shared_asset_inputs 的普通作业采用零初始挂载 + 按需 request_shared_asset 补取。
        assert.equal(beforeFileEntry.initial_delivery, false);
        assert.equal(beforeFileEntry.delivery_mode, "candidate");
        assert.equal(beforeFileEntry.selection_reason, "scope_candidate");
        // 跨领域精确查询用两个明确添加的领域。文件自身只有资料类型建议。
        const dual = { domains: { add: ["mobile", "web"], remove: [] }, platforms: { add: ["ios"], remove: [] } };
        assert.equal((await patch({ version_id: file.version_id, expected_classification_revision: 1,
          classification_changes: dual, content: "混写" })).statusCode, 400);
        const attempts = await Promise.all([correct(1, dual), correct(1, dual)]);
        assert.deepEqual(attempts.map((v) => v.statusCode).sort(), [200, 409]);
        assert.equal(attempts.find((v) => v.statusCode === 409)!.json().classification_revision, 2);
        for (const query of ["domains=web", "domains=mobile", "domains=web&domains=mobile",
          "domains=web&domains=mobile&platforms=ios", "domains=web&kinds=api&match=suggested"]) {
          const result = (await filter(query)).json();
          assert.deepEqual(result.items.map((r: { version_id: string }) => r.version_id), [file.version_id]);
        }
        const emptyPage = (await filter("domains=web&domains=mobile&offset=1")).json();
        assert.deepEqual(emptyPage.items, []);
        assert.deepEqual(emptyPage.counts, { exact: 1, suggested: 0, pending: 0, domains: { web: 1, mobile: 1 }, kinds: {}, platforms: { ios: 1 } });
        const mixed = (await filter("domains=web&kinds=api")).json();
        assert.equal(mixed.items.length, 0);
        assert.deepEqual(mixed.counts, { exact: 0, suggested: 1, pending: 0, domains: {}, kinds: {}, platforms: {} });
        assert.equal((await filter("domains=web&match=suggested")).json().items.length, 0);
        await sql`UPDATE shared_asset_version_classifications SET rule_revision=0 WHERE version_id=${sample.version_id}`;
        await backfill();
        // 阶段 B：历史已创建作业的冻结快照与修订保持不可变；新建作业冻结最新有效分类与新修订。
        const [reReadOld] = await sql`SELECT agent_snapshot_json,
          agent_snapshot_json->>'shared_assets_revision' AS revision FROM jobs WHERE id=${beforeChanges.jobId}`;
        const reReadOldFiles = await sharedModule.hydrateSnapshotSharedAssets(
          sql,
          projectId,
          reReadOld.agent_snapshot_json as Record<string, unknown>,
        );
        assert.deepEqual({ files: reReadOldFiles, revision: reReadOld.revision },
          { files: beforeChanges.files, revision: beforeChanges.revision });
        const afterChanges = await snapshot();
        assert.notEqual(afterChanges.revision, beforeChanges.revision);
        const afterFileEntry = afterChanges.files.find((r) => r.version_id === file.version_id);
        assert.ok(afterFileEntry);
        assert.deepEqual(afterFileEntry.classification.domains, ["mobile", "web"]);
        assert.deepEqual(afterFileEntry.classification.platforms, ["ios"]);
        assert.equal((await filter("domains=web&kinds=document")).json().items.length, 0);
        assert.equal((await filter("domains=mobile&query=100%25")).json().items.length, 1);

        // 同摘要、同路径归属不同，另一个项目与单个 Finding 的目录不共享更正。
        const other = await app.inject({ method: "POST", url: `/projects/${otherProjectId}/shared-assets`,
          headers: { ...uploadHeaders, ...owner }, payload: apiDoc });
        assert.equal(other.statusCode, 201, other.payload);
        assert.notEqual(other.json().version_id, file.version_id);
        assert.deepEqual(other.json().classification.domains, []);
        const projectDenied = await app.inject({ method: "GET", url: `/projects/${otherProjectId}/shared-assets?kinds=api`, headers: auth });
        assert.equal(projectDenied.statusCode, 403);
        assert.equal(projectDenied.json().items, undefined);
        assert.equal(projectDenied.json().counts, undefined);
        assert.equal((await app.inject({ method: "PATCH", url: `/shared-assets/${other.json().id}`, headers: auth,
          payload: { ...guard, summary: "忽略" } })).statusCode, 403);
        const findingCopy = await app.inject({ method: "POST", url: `/findings/${findingId}/shared-assets`,
          headers: uploadHeaders, payload: apiDoc });
        assert.equal(findingCopy.statusCode, 201);
        const findingDirectory = await app.inject({ method: "GET", url: `/findings/${findingId}/shared-assets?kinds=api&match=suggested`, headers: auth });
        assert.deepEqual(findingDirectory.json().counts, { exact: 0, suggested: 1, pending: 0, domains: {}, kinds: {}, platforms: {} });
        assert.deepEqual((await filter("kinds=api")).json().counts, { exact: 0, suggested: 1, pending: 0, domains: {}, kinds: {}, platforms: {} });
        assert.deepEqual(findingDirectory.json().items.map((a: { id: string }) => a.id), [findingCopy.json().id]);
        const platform = platformUpload.json();
        const platformEdit = { method: "PATCH" as const, url: `/shared-assets/${platform.id}/classification`, payload: {
          expected_classification_revision: 1,
          version_id: platform.version_id, classification_changes: dual,
        } };
        assert.equal((await app.inject({ ...platformEdit, headers: auth })).statusCode, 403);
        assert.equal((await app.inject({ ...platformEdit, headers: owner })).statusCode, 200);
        assert.equal((await app.inject({ method: "GET", url: "/platform/shared-assets?domains=mobile", headers: owner })).json().items[0].id, platform.id);

        // 人工排除独立于识别规则。存量缺行允许先编辑，重算只合入自动证据。
        const removed = await correct(2, { kinds: { add: [], remove: ["api"] } });
        assert.equal(removed.statusCode, 200);
        await sql`UPDATE shared_asset_version_classifications SET rule_revision=0 WHERE version_id=${file.version_id}`;
        await sql`DELETE FROM shared_asset_version_classifications WHERE version_id=${other.json().version_id}`;
        const pending = await app.inject({ method: "PATCH", url: `/shared-assets/${other.json().id}/classification`, headers: owner,
          payload: { version_id: other.json().version_id, expected_classification_revision: 0, classification_changes: dual } });
        assert.equal(pending.statusCode, 200, pending.payload);
        assert.equal(pending.json().classification.pending, true);
        assert.equal(await backfill(), 0);
        assert.equal(await backfill(), 0);
        const [recomputed] = await sql`SELECT * FROM shared_asset_version_classifications WHERE version_id=${file.version_id}`;
        assert.equal(recomputed.revision, 4);
        assert.equal(recomputed.rule_revision, ASSET_RULE_REVISION);
        assert.deepEqual(recomputed.observations_json.kinds, ["api"]);
        assert.deepEqual(recomputed.effective_json.kinds, []);
        const [filled] = await sql`SELECT * FROM shared_asset_version_classifications WHERE version_id=${other.json().version_id}`;
        assert.deepEqual(filled.effective_json.suggestions.kinds, ["api"]);
        assert.deepEqual(filled.effective_json.domains, ["mobile", "web"]);
        const restored = await correct(4, { kinds: null });
        assert.deepEqual(restored.json().classification.suggestions.kinds, ["api"]);
        assert.deepEqual(restored.json().classification.kinds, []);
        assert.deepEqual(restored.json().classification.domains, ["mobile", "web"]);
        assert.equal(restored.json().current_version, 1);
        assert.equal(restored.json().metadata_etag, file.metadata_etag);

        // 更新始终基于明确版本。重复当前内容不推进修订，历史内容不能重新成为当前版本。
        const summary = await patch({ summary: "并发写入的说明" });
        assert.equal(summary.statusCode, 200, summary.payload);
        const reclassified = await correct(5, { platforms: null });
        assert.equal(reclassified.statusCode, 200, reclassified.payload);
        assert.equal(reclassified.json().labels_json.summary, "并发写入的说明");
        assert.equal((await patch({ summary: "过期说明" })).statusCode, 409);
        const largeEdit = await app.inject({ method: "PATCH", url: itemUrl + "/classification", headers: auth,
          payload: { classification_changes: { kinds: ["占".repeat(8192)] } } });
        assert.equal(largeEdit.statusCode, 413);
        const rawHeaders = (version: number) => ({
          ...auth, "content-type": "application/octet-stream", "x-asset-content-type": "application/octet-stream",
          "x-expected-version": String(version),
        });
        const replace = (payload: Buffer, version = 1) =>
          app.inject({ method: "POST", url: itemUrl + "/versions", headers: rawHeaders(version), payload });
        const binary = Buffer.from([255, 0, 122, 44, 9]);
        const invalid = await app.inject({ method: "POST", url: itemUrl + "/versions", payload: binary,
          headers: { ...rawHeaders(1), "x-asset-key": "renamed.bin" } });
        assert.equal(invalid.statusCode, 400);
        assert.equal((await replace(apiDoc)).json().classification.revision, 6);
        const updates = await Promise.all([replace(binary), replace(binary)]);
        assert.deepEqual(updates.map((v) => v.statusCode).sort(), [200, 409]);
        const current = updates.find((v) => v.statusCode === 200)!.json();
        assert.equal(current.current_version, 2);
        assert.equal(current.labels_json.summary, "并发写入的说明");
        assert.equal(current.version_origin, "human");
        assert.deepEqual([current.id, current.logical_key, current.project_id], [file.id, key, projectId]);
        assert.deepEqual(current.classification.domains, []);
        assert.equal(current.classification.corrected, false);
        assert.equal(current.classification.observations.format, "binary");
        assert.equal((await correct(6, dual)).statusCode, 409);
        assert.deepEqual((await app.inject({ method: "GET", url: itemUrl + "/content", headers: auth })).rawPayload, binary);
        // 尚未比较内容就必须拒绝只写调用方。历史、当前、新内容和两种媒体类型的响应一致。
        const writer = authModule.generateToken();
        await sql`INSERT INTO api_tokens (name,project_id,token_prefix,token_hash,scopes)
          VALUES ('file-writer',${projectId},${writer.prefix},${writer.hash},${["assets:write"]})`;
        const writerAuth = { authorization: `Bearer ${writer.plaintext}` };
        assert.equal((await app.inject({ method: "GET", url: itemUrl, headers: writerAuth })).statusCode, 403);
        assert.equal((await app.inject({ method: "PATCH", url: itemUrl + "/classification", headers: writerAuth,
          payload: { version_id: current.version_id, expected_classification_revision: 1, classification_changes: dual } })).statusCode, 403);
        for (const payload of [apiDoc, binary, Buffer.from("未出现过")]) {
          const denied = await app.inject({ method: "POST", url: itemUrl + "/versions", payload,
            headers: { ...rawHeaders(2), ...writerAuth } });
          assert.equal(denied.statusCode, 403);
          assert.deepEqual(denied.json(), { error: "ASSETS_READ_REQUIRED" });
          const textDenied = await app.inject({ method: "PATCH", url: itemUrl, headers: writerAuth,
            payload: { expected_version: 2, expected_metadata_etag: current.metadata_etag, content: payload.toString() } });
          assert.equal(textDenied.statusCode, 403);
          assert.equal(textDenied.payload, denied.payload);
        }
        const old = await replace(apiDoc, 2);
        assert.equal(old.statusCode, 409);
        assert.equal(old.json().duplicate_version, 1);
        assert.equal((await replace(binary, 2)).json().current_version, 2);
        assert.equal((await sql`SELECT id FROM shared_asset_versions WHERE asset_id=${file.id}`).length, 2);
        assert.equal((await sql`SELECT revision FROM shared_asset_version_classifications WHERE version_id=${file.version_id}`)[0].revision, 6);
        assert.equal((await sql`SELECT count(*)::int AS n FROM shared_asset_version_classifications
          WHERE version_id IN (${agentFirst.version_id as string},${second.version_id as string})`)[0].n, 2);
        assert.equal("classification" in agentFirst, false);
        const fromJob = `/shared-assets/${second.id}`;
        const byMember = await app.inject({ method: "POST", url: fromJob + "/versions", headers: rawHeaders(2),
          payload: Buffer.from("人工替换后的版本") });
        assert.equal(byMember.statusCode, 200, byMember.payload);
        const latest = (await app.inject({ method: "GET", url: fromJob, headers: auth })).json();
        assert.equal(latest.origin, "agent");
        assert.equal(latest.version_origin, "human");
        assert.equal(latest.created_by_job_id, null);
        assert.equal(latest.version, 3);
        assert.equal((await filter("query=dist%2Fbuild")).json().items[0].version_origin, "human");
        await sql`UPDATE shared_assets SET status='quarantined' WHERE id=${file.id}`;
        await sql`DELETE FROM shared_asset_version_classifications WHERE version_id=${current.version_id}`;
        assert.equal((await app.inject({ method: "GET", url: itemUrl, headers: auth })).statusCode, 409);
        assert.equal((await filter("query=100%25")).json().items.length, 0);
        assert.ok((await replace(apiDoc, 2)).statusCode >= 400);
        await backfill();
        assert.equal((await sql`SELECT * FROM shared_asset_version_classifications WHERE version_id=${current.version_id}`).length, 0);
      });

      await t.test("补算读完旧文件后才收到结果，期间上传的新版本保留自己的判断", async () => {
        const { backfillAssetClassifications } = await import("./domains/shared-assets/classification-backfill.js");
        const upload = await app.inject({ method: "POST", url: `/projects/${projectId}/shared-assets`,
          headers: { ...headers, "x-asset-key": "updates/late.txt" }, payload: Buffer.from("# 旧版\n\n旧说明") });
        assert.equal(upload.statusCode, 201, upload.payload);
        const old = upload.json();
        assert.deepEqual(old.classification.suggestions.kinds, ["document"]);
        await sql`DELETE FROM shared_asset_version_classifications WHERE version_id=${old.version_id}`;
        let updated = 0;
        blobStoreModule.setSharedAssetBlobStoreForTests({
          kind: store.kind, exists: store.exists.bind(store), put: store.put.bind(store),
          get: store.get.bind(store), materializeLocal: store.materializeLocal.bind(store),
          async *readStream(key, signal) {
            yield* store.readStream!(key, signal);
            if (updated || !key.includes(old.content_sha256)) return;
            const response = await app.inject({ method: "PATCH", url: `/shared-assets/${old.id}`,
              headers: { authorization: headers.authorization },
              payload: { expected_version: old.version, expected_metadata_etag: old.metadata_etag,
                content: JSON.stringify({ openapi: "3.1.0", info: { title: "新版", version: "2" }, paths: {} }) } });
            updated = response.statusCode;
          },
        });
        try {
          assert.equal(await backfillAssetClassifications(new AbortController().signal), 0);
        } finally { blobStoreModule.setSharedAssetBlobStoreForTests(store); }
        assert.equal(updated, 200);
        const rows = await sql`SELECT v.version, c.revision, c.observations_json FROM shared_asset_versions v
          LEFT JOIN shared_asset_version_classifications c ON c.version_id=v.id
          WHERE v.asset_id=${old.id} ORDER BY v.version`;
        assert.deepEqual(rows.map((row) => [row.version, row.revision, row.observations_json?.evidence]),
          [[1, null, undefined], [2, 1, "openapi"]]);
      });

      await t.test("#1807 默认开启 90 天保留策略，显式关闭和预览均不归档，归档恢复保留各版本原件及报告、知识和技能目录引用", async () => {
        const auth = { authorization: headers.authorization };
        const directory = `/projects/${projectId}/shared-assets`;
        const original = Buffer.from("共享的第一版\n");
        const current = Buffer.from([0, 13, 10, 255]);
        const uploadFile = async (key: string) => {
          const response = await app.inject({ method: "POST", url: directory, headers: { ...headers, "x-asset-key": key }, payload: original });
          assert.equal(response.statusCode, 201, response.payload);
          return response.json();
        };
        const asset = await uploadFile("retention/history.txt");
        const cited = await uploadFile("retention/cited.txt");
        assert.equal(asset.content_sha256, cited.content_sha256);
        const updated = await app.inject({ method: "POST", url: `/shared-assets/${asset.id}/versions`,
          headers: { ...auth, "content-type": "application/octet-stream", "x-expected-version": "1" }, payload: current });
        assert.equal(updated.statusCode, 200, updated.payload);
        await sql`UPDATE shared_asset_versions SET created_at = now() - interval '91 days' WHERE asset_id IN (${asset.id}, ${cited.id})`;
        const reportId = randomUUID();
        await sql`INSERT INTO task_reports (id, canvas_id, project_id, version, status, input_uri, input_sha256)
          VALUES (${reportId}, ${canvasId}, ${projectId}, 1, 'succeeded', 'retention.json', ${cited.content_sha256})`;
        await sql`INSERT INTO report_asset_citations (task_report_id, section, version_id, scope_type, version, filename, content_sha256, bytes, position)
          VALUES (${reportId}, 'summary', ${cited.version_id}, 'project', 1, 'cited.txt', ${cited.content_sha256}, ${original.length}, 0)`;

        // 这两个对象没有资产版本。仅按共享资产版本判断孤立对象会误删它们。
        const { writeKnowledgeBlob, registerKnowledgeBlob, readKnowledgeBlob } = await import("./domains/project-knowledge/blobs.js");
        const memory = { title: "保留的记录" };
        const catalog = [{ name: "retained" }];
        const knowledgeBlob = await writeKnowledgeBlob(sql, memory);
        const catalogBlob = await writeKnowledgeBlob(sql, catalog);
        for (const object of [knowledgeBlob, catalogBlob]) await registerKnowledgeBlob(sql, object.hash, object.bytes);
        const itemId = randomUUID();
        await sql`INSERT INTO project_knowledge_items (id, project_id, kind, logical_key, title)
          VALUES (${itemId}, ${projectId}, 'memory', 'retention', ${memory.title})`;
        await sql`INSERT INTO project_knowledge_versions (project_id, item_id, version, content_sha256, created_by_type, created_by, sources_json, governance_hash)
          VALUES (${projectId}, ${itemId}, 1, ${knowledgeBlob.hash}, 'human', 'fixture', '[]', ${knowledgeBlob.hash})`;
        await sql`INSERT INTO skill_sources (name, repo_url, catalog_snapshot_hash) VALUES ('retention', 'http://127.0.0.1/catalog', ${catalogBlob.hash})`;
        await sql`UPDATE shared_asset_blobs SET created_at = now() - interval '90 days'
          WHERE content_sha256 IN (${knowledgeBlob.hash}, ${catalogBlob.hash})`;
        const assertStatus = async (expected: "active" | "archived") => {
          const rows = await sql`SELECT id, status, archived_at FROM shared_assets WHERE id IN (${asset.id}, ${cited.id})`;
          assert.deepEqual(Object.fromEntries(rows.map(row => [row.id, row.status])), { [asset.id]: expected, [cited.id]: "active" });
          for (const row of rows) assert.equal(row.archived_at !== null, row.status === "archived");
        };
        const sweep = (dry_run?: boolean) => app.inject({ method: "POST", url: `${directory}/retention/sweep`, headers: auth, payload: { dry_run } });
        // 未写入策略行时默认开启 90 天策略，预览应命中未引用的到期资产且保护被引用资产。
        const defaultPreview = await sweep();
        assert.equal(defaultPreview.statusCode, 200, defaultPreview.payload);
        assert.equal(defaultPreview.json().retention_enabled, true);
        assert.equal(defaultPreview.json().retention_days, 90);
        assert.equal(defaultPreview.json().dry_run, true);
        assert.equal(defaultPreview.json().archived_count, 0);
        assert.equal(defaultPreview.json().protected_counts.recent_usage_observed, 1);
        assert.deepEqual(defaultPreview.json().candidates.map((item: { asset_id: string }) => item.asset_id), [asset.id]);
        await assertStatus("active");

        // 无策略行活跃项目由默认开启 90 天后台巡检真实归档；恢复后即使不预览不下载，再跑巡检也不得立刻重新归档。
        const firstPass = await sharedModule.runSharedAssetRetentionCleanupPass();
        assert.equal(firstPass.projectsScanned, 2);
        assert.equal(firstPass.archivedCount, 1);
        await assertStatus("archived");
        const defaultRestored = await app.inject({ method: "POST", url: `/shared-assets/${asset.id}/restore`, headers: auth });
        assert.equal(defaultRestored.statusCode, 200, defaultRestored.payload);
        assert.ok(defaultRestored.json().restored_at, "恢复响应须记录 restored_at");
        await assertStatus("active");
        const secondPass = await sharedModule.runSharedAssetRetentionCleanupPass();
        assert.equal(secondPass.projectsScanned, 2);
        assert.equal(secondPass.archivedCount, 0);
        await assertStatus("active");
        const restoredDetail = await app.inject({ method: "GET", url: `/shared-assets/${asset.id}`, headers: auth });
        assert.equal(restoredDetail.statusCode, 200, restoredDetail.payload);
        assert.equal(restoredDetail.json().usage.observation_state, "no_recorded_usage");
        assert.ok(restoredDetail.json().retention.hold_reasons.includes("within_retention_window"));
        await sql`UPDATE shared_assets SET restored_at = NULL WHERE id = ${asset.id}`;

        // 无策略行时并发提交独立部分 PATCH，不得相互覆盖字段（platform_enabled 与 retention_enabled=false 须同时生效）。
        const [patchPlatform, patchDisable] = await Promise.all([
          app.inject({ method: "PATCH", url: `${directory}/policy`, headers: auth, payload: { platform_enabled: true } }),
          app.inject({ method: "PATCH", url: `${directory}/policy`, headers: auth, payload: { retention_enabled: false } }),
        ]);
        assert.equal(patchPlatform.statusCode, 200, patchPlatform.payload);
        assert.equal(patchDisable.statusCode, 200, patchDisable.payload);
        const mergedPolicy = await app.inject({ method: "GET", url: `${directory}/policy`, headers: auth });
        assert.equal(mergedPolicy.statusCode, 200, mergedPolicy.payload);
        assert.equal(mergedPolicy.json().platform_enabled, true);
        assert.equal(mergedPolicy.json().retention_enabled, false);

        // 已有策略行时并发提交独立部分 PATCH，同样不得相互覆盖。
        const [patchDays, patchPlatformOff] = await Promise.all([
          app.inject({ method: "PATCH", url: `${directory}/policy`, headers: auth, payload: { retention_days: 45 } }),
          app.inject({ method: "PATCH", url: `${directory}/policy`, headers: auth, payload: { platform_enabled: false } }),
        ]);
        assert.equal(patchDays.statusCode, 200, patchDays.payload);
        assert.equal(patchPlatformOff.statusCode, 200, patchPlatformOff.payload);
        const mergedExisting = await app.inject({ method: "GET", url: `${directory}/policy`, headers: auth });
        assert.equal(mergedExisting.statusCode, 200, mergedExisting.payload);
        assert.equal(mergedExisting.json().platform_enabled, false);
        assert.equal(mergedExisting.json().retention_enabled, false);
        assert.equal(mergedExisting.json().retention_days, 45);

        // 显式关闭保留策略后，后台巡检跳过本项目（只扫描未关闭的 otherProjectId），且非干跑 sweep 返回 409。
        const disabledPass = await sharedModule.runSharedAssetRetentionCleanupPass();
        assert.equal(disabledPass.projectsScanned, 1);
        assert.equal(disabledPass.archivedCount, 0);
        await assertStatus("active");
        const disabled = await sweep(false);
        assert.equal(disabled.statusCode, 409);
        assert.equal(disabled.json().error, "asset_retention_disabled");
        await assertStatus("active");
        const policy = await app.inject({ method: "PATCH", url: `${directory}/policy`, headers: auth,
          payload: { retention_enabled: true, retention_days: 30 } });
        assert.equal(policy.statusCode, 200, policy.payload);

        // 模拟归档提交与关闭策略并发：持有父项目 FOR NO KEY UPDATE 锁期间启动 sweep，
        // 确认 sweep 进入锁等待后写入 retention_enabled=false 并提交事务释放锁，再等待 sweep 返回并确认跳过归档。
        let sweepPromise: ReturnType<typeof sharedModule.sweepProjectSharedAssetRetention> | undefined;
        try {
          await sql.begin(async (tx) => {
            await tx`SELECT id FROM projects WHERE id = ${projectId} FOR NO KEY UPDATE`;
            sweepPromise = sharedModule.sweepProjectSharedAssetRetention({ projectId, dryRun: false });
            let waiting = false;
            for (let attempt = 0; attempt < 100; attempt += 1) {
              const locks = await sql`
                SELECT 1 FROM pg_stat_activity
                 WHERE datname = current_database()
                   AND wait_event_type = 'Lock'
                   AND query LIKE '%FROM projects%FOR SHARE%'
                 LIMIT 1`;
              if (locks.length > 0) {
                waiting = true;
                break;
              }
              await new Promise((resolve) => setTimeout(resolve, 20));
            }
            assert.equal(waiting, true, "归档提交事务应等待父项目行锁释放");
            await tx`
              UPDATE shared_asset_project_policies
                 SET retention_enabled = false, revision = revision + 1, updated_at = now()
               WHERE project_id = ${projectId}`;
          });
          const raceResult = await sweepPromise!;
          assert.equal(raceResult.archived_count, 0);
        } finally {
          await sweepPromise?.catch(() => {});
        }
        await assertStatus("active");
        const reenable = await app.inject({ method: "PATCH", url: `${directory}/policy`, headers: auth,
          payload: { retention_enabled: true, retention_days: 30 } });
        assert.equal(reenable.statusCode, 200, reenable.payload);

        // 即使旧版本只在活跃任务的冻结目录中，整项资产也不能归档。
        const holder = randomUUID();
        const snapshot = sql.json({ shared_assets: [{ version_id: asset.version_id }] });
        await sql`INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json) VALUES
          (${holder}, ${projectId}, ${canvasId}, 'hub_reason', 'pending', ${snapshot}),
          (${randomUUID()}, ${otherProjectId}, ${otherCanvasId}, 'hub_reason', 'pending', ${snapshot})`;
        const detail = async () => {
          const response = await app.inject({ method: "GET", url: `/shared-assets/${asset.id}`, headers: auth });
          assert.equal(response.statusCode, 200, response.payload);
          return response.json();
        };
        const assertHeld = async (job: string, candidateCount: number) => {
          for (const status of ["pending", "claimed", "provisioning", "running", "waiting_human"]) {
            await sql`UPDATE jobs SET status=${status} WHERE id=${job}`;
            const item = await detail();
            assert.deepEqual(item.retention.hold_reasons, ["active_job_candidate"], status);
            assert.equal(item.usage.candidate_count, candidateCount);
            assert.equal(item.usage.observation_state, "no_recorded_usage");
          }
        };
        await assertHeld(holder, 0);
        const held = await sweep(false);
        assert.equal(held.statusCode, 200, held.payload);
        assert.equal(held.json().archived_count, 0);
        await assertStatus("active");

        // 同一任务补写绑定只计一次。只有绑定、没有冻结目录的活跃任务同样受保护。
        const bind = (job: string) => sql`INSERT INTO job_shared_asset_versions (job_id, version_id, mount_path, content_sha256)
          VALUES (${job}, ${asset.version_id}, '/workspace/.deepsonar/shared/project/retention/history.txt', ${asset.content_sha256})`;
        await bind(holder);
        const bound = await detail();
        assert.equal(bound.usage.candidate_count, 1);
        assert.deepEqual(bound.retention.hold_reasons, ["active_job_candidate"]);
        await sql`UPDATE jobs SET status='succeeded' WHERE id=${holder}`;
        const boundOnly = randomUUID();
        await sql`INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json)
          VALUES (${boundOnly}, ${projectId}, ${canvasId}, 'audit', 'pending', '{}'::jsonb)`;
        await bind(boundOnly);
        await assertHeld(boundOnly, 2);
        await sql`UPDATE jobs SET status='succeeded' WHERE id=${boundOnly}`;

        // 本项目任务结束后，其他项目的快照不能继续保护本项目的版本。
        const preview = await sweep();
        assert.equal(preview.statusCode, 200, preview.payload);
        assert.equal(preview.json().dry_run, true);
        assert.equal(preview.json().archived_count, 0);
        assert.equal(preview.json().protected_counts.recent_usage_observed, 1);
        assert.deepEqual(preview.json().candidates.map((item: { asset_id: string }) => item.asset_id), [asset.id]);
        await assertStatus("active");

        const applied = await sweep(false);
        assert.equal(applied.statusCode, 200, applied.payload);
        assert.equal(applied.json().archived_count, 1);
        const afterAppliedPass = await sharedModule.runSharedAssetRetentionCleanupPass();
        assert.equal(afterAppliedPass.projectsScanned, 2);
        assert.equal(afterAppliedPass.archivedCount, 0);
        await assertStatus("archived");
        const restored = await app.inject({ method: "POST", url: `/shared-assets/${asset.id}/restore`, headers: auth });
        assert.equal(restored.statusCode, 200, restored.payload);
        await assertStatus("active");
        const download = await app.inject({ method: "GET", url: `/shared-assets/${asset.id}/content`, headers: auth });
        assert.equal(download.statusCode, 200, download.payload);
        assert.equal(download.headers["x-shared-asset-version-id"], updated.json().version_id);
        assert.deepEqual(download.rawPayload, current);
        const [old] = await sql`SELECT b.blob_uri FROM shared_asset_versions v JOIN shared_asset_blobs b USING (content_sha256)
          JOIN report_asset_citations c USING (content_sha256)
          WHERE v.id=${asset.version_id} AND c.task_report_id=${reportId} AND c.version_id=${cited.version_id}`;
        assert.deepEqual(await sharedModule.readSharedAssetBlob(String(old.blob_uri)), original);
        const [refs] = await sql`SELECT k.content_sha256, s.catalog_snapshot_hash FROM project_knowledge_versions k, skill_sources s
          WHERE k.item_id=${itemId} AND s.name='retention'`;
        assert.deepEqual(await readKnowledgeBlob(sql, String(refs.content_sha256)), memory);
        assert.deepEqual(await readKnowledgeBlob(sql, String(refs.catalog_snapshot_hash)), catalog);
        const actions = await sql`SELECT action FROM audit_logs WHERE resource_id=${asset.id}
          AND action IN ('shared_asset.retention.archive','shared_asset.restore') ORDER BY id`;
        assert.deepEqual(actions.map(row => row.action), [
          "shared_asset.retention.archive",
          "shared_asset.restore",
          "shared_asset.retention.archive",
          "shared_asset.restore",
        ]);
      });

      await sql`DELETE FROM findings WHERE id=${findingId}`;
      assert.equal((await sql`SELECT count(*)::int AS count FROM shared_assets WHERE finding_id=${findingId}`)[0].count, 0);
      assert.equal((await sql`SELECT count(*)::int AS count FROM shared_asset_versions WHERE id=${findingVersionId}`)[0].count, 0);
      assert.equal((await sql`SELECT count(*)::int AS count FROM job_shared_asset_versions WHERE version_id=${findingVersionId}`)[0].count, 0);
      assert.equal((await sql`SELECT count(*)::int AS count FROM shared_assets WHERE project_id=${projectId} AND logical_key='scripts/reproduce.sh'`)[0].count, 1);

      await sql`WITH inserted AS (
        INSERT INTO shared_assets (scope_type,project_id,logical_key,origin,current_version)
        SELECT 'project',${projectId},'bulk/item-' || n || '.txt','system',1 FROM generate_series(1,501) n
        RETURNING id
      ) INSERT INTO shared_asset_versions (asset_id,version,content_sha256,bytes,content_type,origin)
        SELECT id,1,${first.content_sha256},${firstBytes.byteLength},'text/plain','system' FROM inserted`;
      const largeCatalog = await sharedModule.resolveSharedAssetSelection(sql, projectId, []);
      assert.ok(largeCatalog.assets.length > 500, "large active catalogs must stay usable instead of blocking Job creation");

      // 元数据并发条件更新（ETag）与不可变内容版本回归：仅改摘要/标签不推进 current_version，但过期 ETag 返回 409 且保留首笔结果。
      const editableUpload = await app.inject({
        method: "POST",
        url: `/projects/${projectId}/shared-assets`,
        headers: { ...headers, "x-asset-key": "notes/concurrent.md", "x-asset-content-type": "text/markdown", "x-asset-labels": JSON.stringify({ kind: "note" }) },
        payload: Buffer.from("# 初始正文\n"),
      });
      assert.equal(editableUpload.statusCode, 201, editableUpload.payload);
      const editable = editableUpload.json() as { id: string; current_version: number; metadata_etag: string };
      assert.equal(editable.current_version, 1);
      assert.match(editable.metadata_etag, /^[0-9a-f]{64}$/);

      const previewBefore = await app.inject({
        method: "GET",
        url: `/shared-assets/${editable.id}/preview`,
        headers: { authorization: `Bearer ${token.plaintext}` },
      });
      assert.equal(previewBefore.statusCode, 200, previewBefore.payload);
      assert.equal(previewBefore.json().metadata_etag, editable.metadata_etag);

      const firstMetaPatch = await app.inject({
        method: "PATCH",
        url: `/shared-assets/${editable.id}`,
        headers: { authorization: `Bearer ${token.plaintext}`, "content-type": "application/json" },
        payload: { expected_version: 1, expected_metadata_etag: editable.metadata_etag, summary: "首笔摘要" },
      });
      assert.equal(firstMetaPatch.statusCode, 200, firstMetaPatch.payload);
      const afterFirstMeta = firstMetaPatch.json() as { current_version: number; metadata_etag: string; labels_json: Record<string, string> };
      assert.equal(afterFirstMeta.current_version, 1, "仅改元数据不得推进不可变内容版本");
      assert.notEqual(afterFirstMeta.metadata_etag, editable.metadata_etag);
      assert.equal(afterFirstMeta.labels_json.summary, "首笔摘要");

      const staleSummaryPatch = await app.inject({
        method: "PATCH",
        url: `/shared-assets/${editable.id}`,
        headers: { authorization: `Bearer ${token.plaintext}`, "content-type": "application/json" },
        payload: { expected_version: 1, expected_metadata_etag: editable.metadata_etag, summary: "过期覆盖摘要" },
      });
      assert.equal(staleSummaryPatch.statusCode, 409, staleSummaryPatch.payload);
      assert.equal(staleSummaryPatch.json().error, "asset_metadata_conflict");

      const staleLabelsPatch = await app.inject({
        method: "PATCH",
        url: `/shared-assets/${editable.id}`,
        headers: { authorization: `Bearer ${token.plaintext}`, "content-type": "application/json" },
        payload: { expected_version: 1, expected_metadata_etag: editable.metadata_etag, labels: { kind: "stale" } },
      });
      assert.equal(staleLabelsPatch.statusCode, 409, staleLabelsPatch.payload);
      assert.equal(staleLabelsPatch.json().error, "asset_metadata_conflict");

      const [persistedAfterConflict] = await sql`SELECT current_version, labels_json FROM shared_assets WHERE id=${editable.id}`;
      assert.equal(Number(persistedAfterConflict.current_version), 1);
      assert.deepEqual(persistedAfterConflict.labels_json, { kind: "note", summary: "首笔摘要" });

      const contentPatch = await app.inject({
        method: "PATCH",
        url: `/shared-assets/${editable.id}`,
        headers: { authorization: `Bearer ${token.plaintext}`, "content-type": "application/json" },
        payload: { expected_version: 1, expected_metadata_etag: afterFirstMeta.metadata_etag, content: "# 第二版正文\n", summary: "第二版摘要" },
      });
      assert.equal(contentPatch.statusCode, 200, contentPatch.payload);
      const afterContentPatch = contentPatch.json() as { current_version: number; version_id: string; metadata_etag: string };
      assert.equal(afterContentPatch.current_version, 2);
      assert.notEqual(afterContentPatch.metadata_etag, afterFirstMeta.metadata_etag);
      assert.equal((await sql`SELECT count(*)::int AS count FROM shared_asset_versions WHERE asset_id=${editable.id}`)[0].count, 2);

      // 审计写入故障夹具：验证 PATCH 与 DELETE 与 audit_logs 同事务原子提交，审计失败时业务变更全部回滚且不留无审计变更。
      const [{ count: updateAuditsBeforeFault }] = await sql`
        SELECT count(*)::int AS count FROM audit_logs WHERE resource_id=${editable.id} AND action='shared_asset.update'`;
      assert.equal(updateAuditsBeforeFault, 2);
      await sql.unsafe(`
        CREATE OR REPLACE FUNCTION shared_asset_test_fail_audit() RETURNS trigger AS $$
        BEGIN
          IF NEW.action IN ('shared_asset.update', 'shared_asset.delete') THEN
            RAISE EXCEPTION 'forced_audit_write_failure';
          END IF;
          RETURN NEW;
        END;
        $$ LANGUAGE plpgsql;
        CREATE TRIGGER shared_asset_test_fail_audit_trg
          BEFORE INSERT ON audit_logs
          FOR EACH ROW EXECUTE FUNCTION shared_asset_test_fail_audit();
      `);
      try {
        const editVersion = contentPatch.json().version_id;
        const classificationFailure = await app.inject({ method: "PATCH", url: `/shared-assets/${editable.id}/classification`,
          headers: { authorization: headers.authorization }, payload: {
            version_id: editVersion, expected_classification_revision: 1,
            classification_changes: { domains: { add: ["web"], remove: [] } },
          } });
        assert.equal(classificationFailure.statusCode, 500);
        assert.equal((await sql`SELECT revision FROM shared_asset_version_classifications WHERE version_id=${editVersion}`)[0].revision, 1);
        const fileFailure = await app.inject({ method: "POST", url: `/shared-assets/${editable.id}/versions`,
          headers: { authorization: headers.authorization, "content-type": "application/octet-stream",
            "x-expected-version": "2" },
          payload: Buffer.from([0, 1, 2, 3]) });
        assert.equal(fileFailure.statusCode, 500);
        assert.equal((await sql`SELECT id FROM shared_asset_versions WHERE asset_id=${editable.id}`).length, 2);
        const failedUpdate = await app.inject({
          method: "PATCH",
          url: `/shared-assets/${editable.id}`,
          headers: { authorization: `Bearer ${token.plaintext}`, "content-type": "application/json" },
          payload: { expected_version: 2, expected_metadata_etag: afterContentPatch.metadata_etag, summary: "审计失败不得落库" },
        });
        assert.equal(failedUpdate.statusCode, 500, failedUpdate.payload);
        assert.equal(failedUpdate.json().error, "shared_asset_persistence_failed");
        const [rowAfterFailedUpdate] = await sql`SELECT current_version, labels_json FROM shared_assets WHERE id=${editable.id}`;
        assert.equal(Number(rowAfterFailedUpdate.current_version), 2);
        assert.equal((rowAfterFailedUpdate.labels_json as Record<string, string>).summary, "第二版摘要");
        assert.equal((await sql`SELECT count(*)::int AS count FROM audit_logs WHERE resource_id=${editable.id} AND action='shared_asset.update'`)[0].count, 2);

        const failedDelete = await app.inject({
          method: "DELETE",
          url: `/shared-assets/${editable.id}`,
          headers: { authorization: `Bearer ${token.plaintext}`, "x-expected-version-id": afterContentPatch.version_id },
        });
        assert.equal(failedDelete.statusCode, 500, failedDelete.payload);
        assert.equal(failedDelete.json().error, "shared_asset_persistence_failed");
        const [rowAfterFailedDelete] = await sql`SELECT id, status FROM shared_assets WHERE id=${editable.id}`;
        assert.ok(rowAfterFailedDelete, "审计失败时硬删除必须整笔回滚");
        assert.equal(rowAfterFailedDelete.status, "active");
        assert.equal((await sql`SELECT count(*)::int AS count FROM audit_logs WHERE resource_id=${editable.id} AND action='shared_asset.delete'`)[0].count, 0);
      } finally {
        await sql.unsafe(`
          DROP TRIGGER IF EXISTS shared_asset_test_fail_audit_trg ON audit_logs;
          DROP FUNCTION IF EXISTS shared_asset_test_fail_audit();
        `);
      }

      const cleanDelete = await app.inject({
        method: "DELETE",
        url: `/shared-assets/${editable.id}`,
        headers: { authorization: `Bearer ${token.plaintext}`, "x-expected-version-id": afterContentPatch.version_id },
      });
      assert.equal(cleanDelete.statusCode, 200, cleanDelete.payload);
      assert.equal(cleanDelete.json().mode, "deleted");
      assert.equal(cleanDelete.json().version_id, afterContentPatch.version_id);
      assert.equal((await sql`SELECT count(*)::int AS count FROM shared_assets WHERE id=${editable.id}`)[0].count, 0);
      assert.equal((await sql`SELECT count(*)::int AS count FROM audit_logs WHERE resource_id=${editable.id} AND action='shared_asset.delete'`)[0].count, 1);

      // 统一锁序并发回归：同项目内并发上载（createSharedAsset）与在线编辑（PATCH）不得触发 PostgreSQL 40P01 死锁，版本、配额与审计保持一致。
      const lockRaceUpload = await app.inject({
        method: "POST",
        url: `/projects/${projectId}/shared-assets`,
        headers: { ...headers, "x-asset-key": "notes/lock-order.md", "x-asset-content-type": "text/markdown" },
        payload: Buffer.from("lock-v1\n"),
      });
      assert.equal(lockRaceUpload.statusCode, 201, lockRaceUpload.payload);
      const lockAsset = lockRaceUpload.json() as { id: string; current_version: number; metadata_etag: string };
      const [{ bytes: usageBeforeRace }] = await sql`
        SELECT COALESCE(sum(v.bytes),0)::bigint AS bytes
        FROM shared_assets a JOIN shared_asset_versions v ON v.asset_id=a.id
        WHERE a.project_id=${projectId} AND a.scope_type='project'`;
      const peerPayload = Buffer.from("concurrent-peer-upload\n");
      const editPayload = "lock-v2-after-concurrent-edit\n";
      const [concurrentUpload, concurrentPatch, sameKeyConflict] = await Promise.all([
        app.inject({
          method: "POST",
          url: `/projects/${projectId}/shared-assets`,
          headers: { ...headers, "x-asset-key": "notes/lock-peer.md", "x-asset-content-type": "text/markdown" },
          payload: peerPayload,
        }),
        app.inject({
          method: "PATCH",
          url: `/shared-assets/${lockAsset.id}`,
          headers: { authorization: `Bearer ${token.plaintext}`, "content-type": "application/json" },
          payload: { expected_version: 1, expected_metadata_etag: lockAsset.metadata_etag, content: editPayload, summary: "并发编辑摘要" },
        }),
        app.inject({
          method: "POST",
          url: `/projects/${projectId}/shared-assets`,
          headers: { ...headers, "x-asset-key": "notes/lock-order.md", "x-asset-content-type": "text/markdown" },
          payload: Buffer.from("duplicate-upload-same-key\n"),
        }),
      ]);
      assert.equal(concurrentUpload.statusCode, 201, concurrentUpload.payload);
      assert.equal(concurrentPatch.statusCode, 200, concurrentPatch.payload);
      assert.equal(sameKeyConflict.statusCode, 409, sameKeyConflict.payload);
      assert.equal(sameKeyConflict.json().error, "immutable_asset_key_exists");
      const [lockAssetAfter] = await sql`SELECT current_version, labels_json FROM shared_assets WHERE id=${lockAsset.id}`;
      assert.equal(Number(lockAssetAfter.current_version), 2);
      assert.equal((lockAssetAfter.labels_json as Record<string, string>).summary, "并发编辑摘要");
      assert.equal((await sql`SELECT count(*)::int AS count FROM shared_asset_versions WHERE asset_id=${lockAsset.id}`)[0].count, 2);
      const [{ bytes: usageAfterRace }] = await sql`
        SELECT COALESCE(sum(v.bytes),0)::bigint AS bytes
        FROM shared_assets a JOIN shared_asset_versions v ON v.asset_id=a.id
        WHERE a.project_id=${projectId} AND a.scope_type='project'`;
      assert.equal(
        Number(usageAfterRace) - Number(usageBeforeRace),
        peerPayload.byteLength + Buffer.byteLength(editPayload, "utf8"),
      );
      assert.equal((await sql`SELECT count(*)::int AS count FROM audit_logs WHERE resource_id=${lockAsset.id} AND action='shared_asset.update'`)[0].count, 1);
    } finally {
      if (closeApp) await closeApp();
      if (endSql) await endSql();
      await rm(blobDir, { recursive: true, force: true });
      if (databaseCreated) await admin.unsafe(`DROP DATABASE IF EXISTS "${databaseName}"`);
      await admin.end();
    }
  });
}
