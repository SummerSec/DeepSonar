import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import postgres from "postgres";

const base = process.env.TEST_DATABASE_URL;
test("报告只保留最终交付版明确引用的文件", { skip: !base && "需要 TEST_DATABASE_URL" }, async (t) => {
  const admin = postgres(base!, { max: 1 });
  const name = `report_refs_${randomUUID().replaceAll("-", "")}`;
  const dir = await mkdtemp(join(tmpdir(), "report-refs-"));
  const url = new URL(base!);
  url.pathname = `/${name}`;
  await admin`CREATE DATABASE ${admin(name)}`;
  Object.assign(process.env, { DATABASE_URL: url.href, AGENT_MODE: "fake", BLOB_DIR: dir,
    BLOB_STORE: "fs", DEEPSONAR_AUTH_REQUIRED: "true" });
  const { sql, migrate } = await import("./db.js");
  const { default: Fastify } = await import("fastify");
  const app = Fastify(), control = Fastify();
  t.after(async () => {
    await app.close();
    await control.close();
    await sql.end({ timeout: 5 });
    await admin`DROP DATABASE ${admin(name)}`;
    await admin.end();
    await rm(dir, { recursive: true, force: true });
  });
  await migrate();
  const { authHook, generateToken } = await import("./auth.js");
  const { registerRoutes } = await import("./routes.js");
  const api = await import("./domains/platform-api/index.js");
  const { createAttempt } = await import("./domains/job-attempt/application.js");
  const { ingestEvent } = await import("./core.js");
  const { maybeDispatchReport, maybeDispatchFindingReport } = await import("./report.js");
  const { createSharedAsset, updateSharedAsset, deleteSharedAsset } = await import("./domains/shared-assets/index.js");
  app.addHook("onRequest", authHook);
  await app.register((await import("@fastify/websocket")).default);
  registerRoutes(app);
  api.registerPlatformControlRoutes(control);
  await Promise.all([app.ready(),control.ready()]);

  const project = randomUUID(), other = randomUUID(), canvas = randomUUID(), job = randomUUID();
  await sql`INSERT INTO projects(id,name) VALUES (${project},'甲'), (${other},'乙')`;
  await sql`INSERT INTO canvases(id,project_id,title,target_json)
    VALUES (${canvas},${project},'报告版本',${sql.json({ network_policy: { allow_egress: false } })})`;
  await sql`INSERT INTO jobs(id,project_id,canvas_id,type,status,agent_snapshot_json)
    VALUES (${job},${project},${canvas},'audit','succeeded','{}')`;
  await sql`INSERT INTO canvas_nodes(canvas_id,node_type,title,status) VALUES (${canvas},'root','报告版本','analysis_complete')`;
  const token = async (projectId: string, scopes: string[]) => {
    const key = generateToken();
    await sql`INSERT INTO api_tokens(name,project_id,token_prefix,token_hash,scopes)
      VALUES (${randomUUID()},${projectId},${key.prefix},${key.hash},${scopes})`;
    return { authorization: `Bearer ${key.plaintext}` };
  };
  const scopes = ["tasks:read", "assets:read"];
  const owner = await token(project, scopes), outsider = await token(other, scopes);
  const get = (url: string, headers = owner) => app.inject({ method: "GET", url, headers });
  const put = async (key: string, pid = project) => {
    const row = await createSharedAsset({ key, bytes: Buffer.from(key), scope: "project", projectId: pid,
      origin: "human", actor: "上传者", contentType: "text/plain" });
    return { id: String(row.id), etag: String(row.metadata_etag),
      ref: { section: "technical_context", version_id: String(row.version_id), content_sha256: String(row.content_sha256) } };
  };
  const classify = (file: Awaited<ReturnType<typeof put>>) => updateSharedAsset({
    id: file.id, actor: "更正者", classification: { version_id: file.ref.version_id,
      expected_classification_revision: 1, classification_changes: { domains: { add: ["mobile", "web"], remove: [] } } },
  });
  const a = await put("甲.txt"), b = await put("乙.txt"), c = await put("丙.txt"), foreign = await put("甲.txt", other);
  // 阶段 C 报告仅纳入本画布显式关联来源：模拟审计作业在本画布已确认交付 a/b/c，且审计 Attempt 已正常收口避免阻塞 maybeDispatchReport(active_attempt)。
  const auditAttempt = await sql.begin(tx => createAttempt(tx as unknown as typeof sql, job));
  await sql`UPDATE job_attempts SET status = 'succeeded', phase = 'terminal', finished_at = now() WHERE id = ${String(auditAttempt.id)}`;
  const recordCanvasDelivered = async (versionId: string, contentSha256: string) => {
    await sql`
      INSERT INTO job_attempt_effects (
        attempt_id, job_id, effect_id, effect_kind, replay_policy, status,
        resource_identity_json, intent_json, settlement_json, settled_at
      ) VALUES (
        ${String(auditAttempt.id)}, ${job}, ${`shared_asset_deliver:${versionId}`},
        'shared_asset_deliver', 'never', 'settled',
        ${sql.json({ version_id: versionId, content_sha256: contentSha256 })},
        ${sql.json({ mode: "on_demand" })},
        ${sql.json({ outcome: "delivered", external_effect: true })},
        now()
      ) ON CONFLICT DO NOTHING`;
  };
  await recordCanvasDelivered(a.ref.version_id, a.ref.content_sha256);
  await recordCanvasDelivered(b.ref.version_id, b.ref.content_sha256);
  await recordCanvasDelivered(c.ref.version_id, c.ref.content_sha256);
  const task = async () => {
    const result = await sql.begin(tx => maybeDispatchReport(tx as unknown as typeof sql, canvas));
    assert.equal(result.dispatched, true, JSON.stringify(result));
    const [row] = await sql`SELECT * FROM task_reports WHERE canvas_id=${canvas} ORDER BY version DESC LIMIT 1`;
    return row;
  };
  const prepare = async (jobId: string, deliveredVersionIds?: ReadonlySet<string>) => {
    const [row] = await sql`UPDATE jobs SET status='running',started_at=now(),lease_expires_at=now()+interval '1 hour'
      WHERE id=${jobId} RETURNING payload_json`;
    const input = JSON.parse(row.payload_json.report_input_json);
    const attempt = await sql.begin(tx => createAttempt(tx as unknown as typeof sql, jobId));
    for (const source of (input.shared_asset_sources ?? []) as Array<{ version_id: string; content_sha256: string; mount_path: string }>) {
      if (deliveredVersionIds && !deliveredVersionIds.has(source.version_id)) continue;
      const readPath = source.mount_path;
      await sql`
        INSERT INTO job_attempt_effects (
          attempt_id, job_id, effect_id, effect_kind, replay_policy, status,
          resource_identity_json, intent_json, settlement_json, settled_at
        ) VALUES (
          ${String(attempt.id)}, ${jobId}, ${`shared_asset_deliver:${source.version_id}`},
          'shared_asset_deliver', 'never', 'settled',
          ${sql.json({ version_id: source.version_id, content_sha256: source.content_sha256, mount_path: readPath, bytes: 0 })},
          ${sql.json({ mode: "initial", reserved_bytes: 0 })},
          ${sql.json({ outcome: "delivered", external_effect: true, read_path: readPath, delivered_bytes: 0, counted_bytes: 0 })},
          now()
        )`;
    }
    const grant = await api.mintJobCapabilityToken(jobId);
    let count = 0;
    api.registerRuntimeHandler(jobId, async context => {
      if (context.completionPhase === "prepare") { count++; return { completion_prepared: true }; }
      if (context.completionPhase === "commit") {
        await ingestEvent(jobId, { v: 1, event_id: context.eventId, type: "done", payload: context.input }, String(attempt.id));
      }
      return {};
    }, ["mark_job_done"]);
    const post = (revision: number, assets: typeof a.ref[], version = row.payload_json.report_version, key = randomUUID(),
      summary = "本报告记录两个来源。丙.txt 仅作为文件名样例，并未作为本版依据。") => control.inject({
      method: "POST", url: `/control/v1/jobs/${jobId}/operations/mark_job_done`,
      headers: { authorization: `Bearer ${grant.token}`, "idempotency-key": key, "x-deepsonar-proposal-revision": String(revision) },
      payload: { summary, report_citations: { report_version: version, assets } },
    });
    return { post, input, prepared: () => count };
  };
  const first = await task();
  const endpoint = `/reports/${first.id}/citations`;
  const one = await prepare(String(first.report_job_id));
  assert.equal(one.input.shared_asset_sources.length, 3);
  await t.test("受控提案拒绝错版、同摘要跨项目、摘要不符和重复引用，修正前不接纳", async () => {
    for (const [i, refs] of [[a.ref], [foreign.ref], [{ ...a.ref, content_sha256: b.ref.content_sha256 }], [a.ref, a.ref]].entries()) {
      const res = await one.post(i, refs, i === 0 ? 2 : 1);
      assert.equal(res.statusCode, 409, res.payload);
      assert.equal(res.json().repair.category, "model_correctable");
      assert.match(res.json().repair.next_action, /Idempotency-Key/);
      assert.ok(res.json().repair.message);
    }
    assert.equal(one.prepared(), 0);
    assert.equal((await get(endpoint)).statusCode, 409);
  });
  const key = randomUUID();
  const done = await one.post(4, [a.ref,b.ref], 1, key);
  assert.equal(done.statusCode, 200, done.payload);
  await t.test("提供三份只列两份，重复提交不能重复定稿，报告中提到文件名也不能新增引用", async () => {
    const repeat = await one.post(4, [a.ref,b.ref], 1, key);
    assert.equal(repeat.statusCode, 401, repeat.payload);
    assert.equal(repeat.json().error_code, "CAPABILITY_TOKEN_REVOKED");
    assert.equal(one.prepared(), 1);
    const result = await get(endpoint);
    assert.equal(result.statusCode, 200, result.payload);
    assert.equal(result.json().recorded, true);
    assert.deepEqual(result.json().items.map((i: {version_id: string}) => i.version_id), [a.ref.version_id,b.ref.version_id]);
    const body = (await get(`/reports/${first.id}/markdown`)).payload;
    assert.match(body, /引用的共享资产/);
    assert.ok(body.includes(a.ref.content_sha256) && body.includes(b.ref.content_sha256));
    assert.ok(!body.includes(c.ref.content_sha256));
    assert.equal((await get(`${endpoint}/${c.ref.version_id}/preview`)).statusCode, 404);
  });
  let aV2VersionId = "";
  let aV2Sha = "";
  await t.test("更新后旧报告仍读原文件，报告与原件权限分开，作业清单变化不重绑", async () => {
    const cited = (await get(endpoint)).json();
    const markdown = (await get(`/reports/${first.id}/markdown`)).rawPayload;
    await classify(a);
    const updatedA = await updateSharedAsset({ id: a.id, expectedVersion: 1, expectedMetadataEtag: a.etag,
      actor: "编辑者", content: "新版", summary: "当前目录的新说明" });
    aV2VersionId = String(updatedA.version_id);
    aV2Sha = String(updatedA.content_sha256);
    assert.deepEqual((await get(endpoint)).json(), cited);
    assert.deepEqual((await get(`/reports/${first.id}/markdown`)).rawPayload, markdown);
    assert.equal("classification" in cited.items[0], false);
    const file = `${endpoint}/${a.ref.version_id}`;
    const reader = await token(project, ["tasks:read"]);
    assert.equal((await get(endpoint, reader)).statusCode, 200);
    assert.equal((await get(file+"/content", reader)).statusCode, 403);
    assert.equal((await get(file+"/preview", await token(project, ["assets:read"]))).statusCode, 403);
    assert.equal((await get(file+"/preview", outsider)).statusCode, 403);
    assert.equal((await get(file+"/preview")).json().content, "甲.txt");
    await sql`DELETE FROM job_shared_asset_versions WHERE job_id=${first.report_job_id}`;
    assert.equal((await deleteSharedAsset(b.id, { expectedVersionId: b.ref.version_id })).mode, "archived");
    assert.equal((await get(`${endpoint}/${b.ref.version_id}/content`)).payload, "乙.txt");
    await sql`UPDATE shared_assets SET status='quarantined' WHERE id=${b.id}`;
    assert.equal((await get(`${endpoint}/${b.ref.version_id}/preview`)).statusCode, 409);
    assert.equal((await get(file+"/content")).payload, "甲.txt");
  });
  await t.test("任务报告第二版替换不完整正文时丢弃草稿引用，第一版引用不变", async () => {
    const second = await task();
    assert.equal(second.version, 2);
    const two = await prepare(String(second.report_job_id));
    const result = await two.post(0, [{ ...c.ref, section: "summary" }], 2, randomUUID(), "只提交一份简短摘要");
    assert.equal(result.statusCode, 200, result.payload);
    assert.deepEqual((await get(`/reports/${second.id}/citations`)).json(), { recorded: true, items: [] });
    assert.equal((await get(endpoint)).json().items.length, 2);
  });
  await t.test("单项报告按自己的读取权限复查原件，旧报告不补猜", async () => {
    const finding = randomUUID();
    await sql`INSERT INTO findings(id,project_id,job_id,fingerprint,title,severity,verify_status)
      VALUES (${finding},${project},${job},'sample','单项记录','medium','confirmed')`;
    await sql`INSERT INTO finding_verification_rounds(finding_id,attempt,status,proposed_verdict,final_outcome,finished_at)
      VALUES (${finding},1,'confirmed','confirmed','confirmed',now())`;
    await recordCanvasDelivered(aV2VersionId, aV2Sha);
    const result = await sql.begin(tx => maybeDispatchFindingReport(tx as unknown as typeof sql, finding));
    assert.ok(result.dispatched, JSON.stringify(result));
    const runner = await prepare(String(result.job_id));
    const latest = runner.input.shared_asset_sources.find((s: { version_id: string }) => s.version_id !== c.ref.version_id);
    const a2 = { id: latest.version_id, sha: latest.content_sha256 };
    const accepted = await runner.post(0, [c.ref, { version_id: a2.id, content_sha256: a2.sha, section: "summary" }], 1, randomUUID(), "单项记录的报告正文包含所需的说明，请查看随报告列出的文件。");
    assert.equal(accepted.statusCode, 200, accepted.payload);
    const path = `/reports/${result.report_id}/citations`;
    const reader = await token(project, ["findings:read","assets:read"]);
    assert.equal((await get(path)).statusCode, 403);
    const versions = `/findings/${finding}/reports`;
    assert.equal((await get(versions)).statusCode, 403);
    assert.equal((await get(versions, outsider)).statusCode, 403);
    const history = (await get(versions, reader)).json();
    assert.deepEqual(history.map((v: {id: string}) => v.id), [result.report_id]);
    assert.ok(!("input_uri" in history[0]));
    const listed = await get(path, reader);
    assert.equal(listed.json().items.length, 1, listed.payload);
    await classify(c);
    assert.deepEqual((await get(path, reader)).json(), listed.json());
    assert.equal("classification" in listed.json().items[0], false);
    assert.equal((await get(`${path}/${c.ref.version_id}/content`, reader)).payload, "丙.txt");
    await sql`INSERT INTO task_reports(canvas_id,project_id,version,status,input_uri,input_sha256)
      VALUES (${canvas},${project},3,'succeeded','history','history') RETURNING id`.then(async ([row]) => {
        assert.deepEqual((await get(`/reports/${row.id}/citations`)).json(), { recorded: false, items: [] });
      });
  });
  await t.test("只交付平台技术资料引用，关闭平台资产后保留记录且先判权限", async () => {
    const row = await createSharedAsset({ key: "policy.txt", bytes: Buffer.from("平台资料"), scope: "platform",
      origin: "human", actor: "上传者", contentType: "text/plain" });
    const ref = { version_id: String(row.version_id), content_sha256: String(row.content_sha256), section: "technical_context" };
    await sql`INSERT INTO shared_asset_project_policies(project_id,platform_enabled) VALUES (${project},true)
      ON CONFLICT (project_id) DO UPDATE SET platform_enabled=true`;
    await recordCanvasDelivered(ref.version_id, ref.content_sha256);
    const report = await task();
    const runner = await prepare(String(report.report_job_id));
    const done = await runner.post(0, [ref, { ...c.ref, section: "summary" }], report.version);
    assert.equal(done.statusCode, 200, done.payload);
    const path = `/reports/${report.id}/citations`;
    const listed = (await get(path)).json();
    assert.deepEqual(listed.items.map((i: { version_id: string }) => i.version_id), [ref.version_id]);
    const file = `${path}/${ref.version_id}/content`;
    assert.equal((await get(file)).payload, "平台资料");
    await sql`UPDATE shared_asset_project_policies SET platform_enabled=false WHERE project_id=${project}`;
    assert.deepEqual((await get(path)).json(), listed);
    assert.equal((await get(file)).statusCode, 403);
    await sql`UPDATE shared_assets SET status='quarantined' WHERE id=${String(row.id)}`;
    assert.equal((await get(file)).statusCode, 403);
    await sql`UPDATE shared_asset_project_policies SET platform_enabled=true WHERE project_id=${project}`;
    assert.equal((await get(file)).statusCode, 409);
  });
  await t.test("ADR-0033 未在本 Attempt 确认交付的候选不得进入 report_citations", async () => {
    const report = await task();
    // 此时 a 已升版至 v2，仅交付 c.ref；验证未交付的本版冻结候选 latestA 被拒绝，已确认交付的 c.ref 被接纳。
    const runner = await prepare(String(report.report_job_id), new Set([c.ref.version_id]));
    const latestA = (runner.input.shared_asset_sources as Array<{ version_id: string; content_sha256: string }>)
      .find((source) => source.version_id !== c.ref.version_id);
    assert.ok(latestA, "本版报告冻结来源应包含除 c 外的另一条活跃候选");
    const rejected = await runner.post(
      0,
      [{ section: "technical_context", version_id: latestA.version_id, content_sha256: latestA.content_sha256 }],
      report.version,
    );
    assert.equal(rejected.statusCode, 409, rejected.payload);
    assert.equal(rejected.json().repair.category, "model_correctable");
    assert.match(rejected.json().repair.message, /确认交付/);
    const accepted = await runner.post(1, [c.ref], report.version);
    assert.equal(accepted.statusCode, 200, accepted.payload);
  });
});
