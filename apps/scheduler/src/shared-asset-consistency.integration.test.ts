import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { Worker } from "node:worker_threads";
import postgres from "postgres";
import type { Actor } from "./auth.js";
import { classificationSamples } from "./domains/shared-assets/classification-quality.fixture.js";

const base = process.env.TEST_DATABASE_URL;
test("共享文件提交、失败清理与单轨分类一致性", { skip: !base && "需要 TEST_DATABASE_URL" }, async (t) => {
  const admin = postgres(base!, { max: 1 });
  const db = `file_write_${randomUUID().replaceAll("-", "")}`;
  const dir = await mkdtemp(join(tmpdir(), "asset-commit-"));
  const url = new URL(base!);
  url.pathname = "/" + db;
  await admin`CREATE DATABASE ${admin(db)}`;
  Object.assign(process.env, {
    DATABASE_URL: url.href, AGENT_MODE: "fake", BLOB_DIR: dir, BLOB_STORE: "fs",
    DEEPSONAR_AUTH_REQUIRED: "true", DEEPSONAR_SHARED_ASSET_PROJECT_QUOTA_BYTES: "4096",
  });
  const { sql, migrate } = await import("./db.js");
  const { default: Fastify } = await import("fastify");
  const app = Fastify();
  t.after(async () => {
    await app.close();
    await sql.end({ timeout: 5 });
    await admin`DROP DATABASE ${admin(db)}`;
    await admin.end();
    await rm(dir, { recursive: true, force: true });
  });
  await migrate();
  const { createSharedAsset, updateSharedAsset } = await import("./domains/shared-assets/application.js");
  const { registerSharedAssetRoutes } = await import("./domains/shared-assets/routes.js");
  const { AssetConflict, readClassification, saveClassification } = await import("./domains/shared-assets/classification.js");
  const { reclaimAssetUploads } = await import("./domains/shared-assets/upload-storage.js");
  const { getSharedAssetBlobStore, setSharedAssetBlobStoreForTests, LocalBlobStore } = await import("./blob-store/index.js");
  const store = getSharedAssetBlobStore();
  assert.ok(store instanceof LocalBlobStore);
  const project = randomUUID();
  await sql`INSERT INTO projects (id, name) VALUES (${project}, '文件测试')`;
  const internal: Actor = { type: "internal", name: "本地验收", id: null, projectId: project, scopes: ["admin"] };
  let actor = internal;
  let sessionId: string | undefined;
  app.addHook("onRequest", async req => {
    req.actor = actor;
    req.authenticatedSessionId = sessionId;
  });
  app.addContentTypeParser("application/octet-stream", { parseAs: "buffer" }, (_req, data, done) => done(null, data));
  registerSharedAssetRoutes(app);
  await app.ready();
  const upload = async (key: string, value: string, platform = false) => createSharedAsset({
    scope: platform ? "platform" : "project", projectId: platform ? null : project,
    origin: "human", actor: "验收", key, bytes: Buffer.from(value), contentType: "text/plain",
  });
  const files = async () => (await readdir(dir, { recursive: true, withFileTypes: true }))
    .filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name)).sort();
  const row = await upload("说明.txt", "初版");
  const put = (content: string) => ({ id: String(row.id), content: Buffer.from(content), actor: "验收", expectedVersion: 1 });
  const oldContent = async () => {
    const [old] = await sql`SELECT a.current_version,b.blob_uri FROM shared_assets a JOIN shared_asset_versions v
      ON a.id=v.asset_id AND v.version=1 JOIN shared_asset_blobs b USING(content_sha256) WHERE a.id=${String(row.id)}`;
    assert.equal(Number(old.current_version), 1);
    assert.equal((await store.get(String(old.blob_uri))).toString(), "初版");
  };

  await t.test("配额拒绝不写新对象，首次上传和更新共用上限", async () => {
    const before = await files();
    await assert.rejects(updateSharedAsset(put("a".repeat(4096))), /asset_quota_exceeded/);
    await assert.rejects(upload("超额文件.txt", "b".repeat(4096)), /asset_quota_exceeded/);
    assert.deepEqual(await files(), before);
    await oldContent();
  });

  for (const full of [true, false]) await t.test(`配额${full ? "已满" : "有余量"}时，重复不计费，撤权在预留前生效`, async t => {
    const owner = randomUUID();
    await sql`INSERT INTO projects (id,name) VALUES (${owner},${full ? "已用满" : "有余量"})`;
    const first = await createSharedAsset({scope: "project",projectId: owner,key: "计划.txt",bytes: Buffer.from("a"),
      contentType: "text/plain",origin: "human",actor: "验收"});
    const next = { id: String(first.id), actor: "验收", expectedVersion: 1, content: Buffer.alloc(full ? 4095 : 1, "b") };
    await updateSharedAsset(next);
    const before = await files();
    const repeat = await updateSharedAsset({ ...next, expectedVersion: 2 });
    assert.equal(repeat.version, 2);
    await assert.rejects(updateSharedAsset({ ...next, expectedVersion: 2, content: Buffer.from("a") }),
      error => error instanceof AssetConflict && error.details.duplicate_version === 1);
    if (full) await assert.rejects(updateSharedAsset({ ...next, expectedVersion: 2, content: Buffer.from("c") }), /asset_quota_exceeded/);
    assert.deepEqual(await files(), before);
    // 请求入口取得可读写身份后，预留前权限已被收回。仍要在数据库内重验。
    const [token] = await sql`INSERT INTO api_tokens(name,project_id,token_prefix,token_hash,scopes)
      VALUES ('预留复核',${owner},${owner},'test',ARRAY['assets:write']) RETURNING id`;
    actor = { type: "api_token", id: token.id, name: "预留复核", projectId: owner, scopes: ["assets:read", "assets:write"] };
    const write = t.mock.method(store, "put");
    try {
      for (const payload of [next.content, Buffer.from("a"), Buffer.from("c")]) {
        const response = await app.inject({ method: "POST", url: `/shared-assets/${next.id}/versions`,
          headers: { "content-type": "application/octet-stream", "x-expected-version": "2" }, payload });
        assert.equal(response.statusCode, 403, response.payload);
        assert.deepEqual(response.json(), { error: "asset_scope_forbidden" });
      }
      await sql`UPDATE api_tokens SET revoked_at=now() WHERE id=${token.id}`;
      const response = await app.inject({ method: "POST", url: `/projects/${owner}/shared-assets`,
        headers: { "content-type": "application/octet-stream", "x-asset-key": "new.txt" }, payload: Buffer.from("d") });
      assert.equal(response.statusCode, 403, response.payload);
      assert.deepEqual(response.json(), { error: "asset_scope_forbidden" });
    } finally { actor = internal; }
    assert.equal(write.mock.callCount(), 0);
    assert.equal((await sql`SELECT id FROM shared_asset_uploads WHERE quota_scope=${"project:" + owner}`).length, 0);
    assert.equal((await sql`SELECT id FROM audit_logs WHERE project_id=${owner} AND result='ok'`).length, 0);
    assert.equal((await sql`SELECT id FROM shared_asset_versions WHERE asset_id=${next.id}`).length, 2);
    assert.deepEqual(await files(), before);
    const [saved] = await sql`SELECT current_version FROM shared_assets WHERE id=${next.id}`;
    assert.equal(saved.current_version, 2);
  });

  await t.test("审计回滚清理本次写入，保留其他文件正在使用的相同内容", async () => {
    await upload("已有.txt", "已保存的内容");
    const before = await files();
    for (const content of ["仅本次提供的内容", "已保存的内容"]) {
      await assert.rejects(updateSharedAsset({ ...put(content), onBeforeCommit: async () => { throw Error("审计失败"); } }), /审计失败/);
      assert.deepEqual(await files(), before);
      await oldContent();
    }
  });

  await t.test("并发升版先占配额，落后的写入不留文件，使用者仍能读取两个已提交版本", async t => {
    const asset = await upload("并发.txt", "旧版");
    const before = await files();
    const original = store.put.bind(store);
    const version = (value: string) => updateSharedAsset({ ...put(value), id: String(asset.id) });
    const slow = "a".repeat(3000);
    t.mock.method(store, "put", async (...args: Parameters<typeof store.put>) => {
      await original(...args);
      if (args[1].toString() !== slow) return;
      await assert.rejects(upload("抢占.txt", "b".repeat(1200)), /asset_quota_exceeded/);
      await version("先提交的新版");
    });
    await assert.rejects(version(slow), /asset_version_conflict/);
    assert.equal((await files()).length, before.length + 1);
    const versions = await sql`SELECT v.version,b.blob_uri FROM shared_asset_versions v
      JOIN shared_asset_blobs b USING(content_sha256) WHERE v.asset_id=${String(asset.id)} ORDER BY v.version`;
    assert.deepEqual(await Promise.all(versions.map(async v => (await store.get(v.blob_uri)).toString())), ["旧版", "先提交的新版"]);
    assert.equal((await sql`SELECT id FROM shared_asset_uploads`).length, 0);
  });

  await t.test("不同文件同时写入同一份内容，保留两条版本且只登记一个原件", async t => {
    const before = await files();
    const original = store.put.bind(store);
    let second = false;
    t.mock.method(store, "put", async (...args: Parameters<typeof store.put>) => {
      await original(...args);
      if (second) return;
      second = true;
      await upload("乙.txt", "共同原件");
    });
    const a = await upload("甲.txt", "共同原件");
    assert.ok(second);
    const refs = await sql`SELECT v.asset_id,b.blob_uri FROM shared_asset_versions v JOIN shared_asset_blobs b
      USING(content_sha256) WHERE v.content_sha256=${String(a.content_sha256)}`;
    assert.equal(new Set(refs.map(r => r.asset_id)).size, 2);
    assert.equal(new Set(refs.map(r => r.blob_uri)).size, 1);
    assert.equal((await store.get(refs[0]!.blob_uri)).toString(), "共同原件");
    assert.equal((await files()).length, before.length + 1);
    assert.equal((await sql`SELECT id FROM shared_asset_uploads`).length, 0);
  });

  await t.test("回滚清理失败仍占配额，重连存储后只回收超时的独占副本", async t => {
    const before = await files();
    t.mock.method(store, "delete", async () => { throw Error("暂不可用"); });
    await assert.rejects(updateSharedAsset({ ...put("c".repeat(3000)),
      onBeforeCommit: async () => { throw Error("提交未成功"); } }), /提交未成功/);
    const rows = await sql`SELECT id,bytes FROM shared_asset_uploads`;
    assert.equal(rows.length, 1);
    assert.equal(Number(rows[0]!.bytes), 3000);
    await assert.rejects(upload("超限.txt", "d".repeat(1200)), /asset_quota_exceeded/);
    const signal = new AbortController().signal;
    setSharedAssetBlobStoreForTests(new LocalBlobStore(dir));
    try {
      await reclaimAssetUploads(signal);
      assert.equal((await files()).length, before.length + 1);
      await sql`UPDATE shared_asset_uploads SET expires_at=clock_timestamp() WHERE id=${rows[0]!.id}`;
      await reclaimAssetUploads(signal);
      await reclaimAssetUploads(signal);
      assert.deepEqual(await files(), before);
      assert.equal((await sql`SELECT id FROM shared_asset_uploads`).length, 0);
      await oldContent();
      await upload("重试.txt", "d".repeat(1200));
    } finally { setSharedAssetBlobStoreForTests(store); }
  });

  await t.test("写入进程在事务提交前退出，另一个进程只回收未登记的副本", async () => {
    const before = await files();
    // 独立进程在最后一次数据库写入后直接退出，不执行 finally，模拟上传中断。
    await promisify(execFile)(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", `
      import { createSharedAsset } from "./src/domains/shared-assets/application.ts";
      await createSharedAsset({ scope: "project", projectId: process.env.FIXTURE_PROJECT,
        origin: "human", actor: "验收", key: "未提交.txt", contentType: "text/plain", bytes: Buffer.from("进程中断"),
        onBeforeCommit: async () => process.exit(0) });
      throw Error("未进入提交前回调");
    `], { cwd: new URL("..", import.meta.url), env: { ...process.env, FIXTURE_PROJECT: project }, timeout: 20_000 });
    assert.equal((await files()).length, before.length + 1);
    assert.equal((await sql`SELECT id FROM shared_assets WHERE logical_key='未提交.txt'`).length, 0);
    const expired = await sql`UPDATE shared_asset_uploads SET expires_at=clock_timestamp() RETURNING id`;
    assert.equal(expired.length, 1);
    await reclaimAssetUploads(new AbortController().signal);
    assert.deepEqual(await files(), before);
    assert.equal((await sql`SELECT id FROM shared_asset_uploads`).length, 0);
    await oldContent();
  });

  await t.test("先关闭项目开关时，拒绝尚未提交的平台新版，原件与审计不变", async t => {
    const asset = await upload("平台.txt", "平台第一版", true);
    await sql`INSERT INTO shared_asset_project_policies(project_id,platform_enabled) VALUES (${project},true)`;
    const before = await files();
    const original = store.put.bind(store);
    const spy = t.mock.method(store, "put", async (...args: Parameters<typeof store.put>) => {
      await original(...args);
      await sql`UPDATE shared_asset_project_policies SET platform_enabled=false WHERE project_id=${project}`;
    });
    const res = await app.inject({ method: "POST", url: `/shared-assets/${asset.id}/versions`,
      headers: { "content-type": "application/octet-stream", "x-expected-version": "1" }, payload: Buffer.from("平台第二版") });
    assert.equal(spy.mock.callCount(), 1);
    assert.equal(res.statusCode, 403);
    assert.deepEqual(res.json(), { error: "asset_scope_forbidden" });
    assert.deepEqual(await files(), before);
    const [saved] = await sql`SELECT current_version FROM shared_assets WHERE id=${String(asset.id)}`;
    assert.equal(Number(saved.current_version), 1);
    assert.equal((await sql`SELECT id FROM audit_logs WHERE resource_id=${String(asset.id)} AND action='shared_asset.update' AND result='ok'`).length, 0);
  });

  await t.test("只读详情的校验值允许独立更正分类，拒绝覆盖他人的说明", async t => {
    const asset = await upload("摘要对照.txt", "固定的正文");
    const url = `/shared-assets/${asset.id}`;
    const read = t.mock.method(store, "get");
    const initial = (await app.inject({ method: "GET", url })).json();
    assert.equal(initial.metadata_etag, asset.metadata_etag);
    const guard = { expected_version: initial.current_version, expected_metadata_etag: initial.metadata_etag };
    const correction = await app.inject({ method: "PATCH", url: url + "/classification", payload: {
      version_id: initial.version_id, expected_classification_revision: initial.classification.revision,
      classification_override: { platforms: ["ios"] },
    } });
    assert.equal(correction.statusCode, 200, correction.payload);
    assert.equal(correction.json().metadata_etag, guard.expected_metadata_etag);
    assert.equal(correction.json().classification.source, "manual");
    const save = (summary: string) => app.inject({ method: "PATCH", url, payload: { ...guard, summary } });
    const first = await save("第一份摘要");
    assert.equal(first.statusCode, 200, first.payload);
    assert.notEqual(first.json().metadata_etag, guard.expected_metadata_etag);
    assert.deepEqual(first.json().classification.platforms, ["ios"]);
    assert.equal(first.json().classification.source, "manual");
    const second = await save("第二份摘要");
    assert.equal(second.statusCode, 409);
    assert.deepEqual(second.json(), { error: "asset_metadata_conflict", current_version: 1 });
    assert.equal((await app.inject({ method: "GET", url })).json().labels_json.summary, "第一份摘要");
    assert.equal(read.mock.callCount(), 0);
  });

  async function writerWaiting(tx: import("postgres").ISql) {
    for (let n = 0; n < 100; n++) {
      const [waiting] = await tx`SELECT 1 FROM pg_stat_activity WHERE datname=current_database()
        AND pg_backend_pid()=ANY(pg_blocking_pids(pid))`;
      if (waiting) return true;
      await delay(20);
    }
    return false;
  }

  await t.test("正文换版先持锁，已提交的旧删除确认不能删除新版，重新确认才可删除", async () => {
    const asset = await upload("删除确认.txt", "原稿");
    const id = String(asset.id), url = `/shared-assets/${id}`;
    const remove = (version: string) => app.inject({ method: "DELETE", url, headers: { "x-expected-version-id": version } }).then(res => res);
    let pending!: ReturnType<typeof remove>;
    let blocked = false;
    const updated = await updateSharedAsset({
      id, actor: "编辑者", content: "第二稿", expectedVersion: 1, expectedMetadataEtag: String(asset.metadata_etag),
      onBeforeCommit: async tx => {
        pending = remove(String(asset.version_id));
        blocked = await writerWaiting(tx);
      },
    });
    const stale = await pending;
    assert.ok(blocked);
    assert.equal(stale.statusCode, 409, stale.payload);
    assert.deepEqual(stale.json(), { error: "asset_version_conflict" });
    assert.equal((await app.inject({ method: "GET", url: url + "/content" })).payload, "第二稿");
    const audit = () => sql`SELECT before_json,after_json FROM audit_logs WHERE resource_id=${id} AND action='shared_asset.delete' AND result='ok'`;
    assert.equal((await audit()).length, 0);
    const receipt = await remove(String(updated.version_id));
    assert.equal(receipt.statusCode, 200, receipt.payload);
    assert.deepEqual(receipt.json(), { id, version_id: updated.version_id, deleted: true, mode: "deleted", reason: null });
    const rows = await audit();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].before_json.version_id, updated.version_id);
    assert.deepEqual(rows[0].after_json, receipt.json());
    assert.equal((await app.inject({ method: "GET", url })).statusCode, 404);
  });

  await t.test("删除需要本文件的版本标识，单改说明和分类不使正文确认过期", async () => {
    const asset = await upload("核对确认.txt", "确认原件");
    const id = String(asset.id), url = `/shared-assets/${id}`;
    const remove = (version?: string) => app.inject({ method: "DELETE", url,
      headers: version ? { "x-expected-version-id": version } : {} });
    for (const value of [undefined, "1"]) assert.equal((await remove(value)).statusCode, 400);
    const [untouched] = await sql`SELECT status, current_version FROM shared_assets WHERE id=${id}`;
    assert.equal(untouched.status, "active");
    assert.equal(Number(untouched.current_version), 1);
    assert.equal((await sql`SELECT id FROM audit_logs WHERE resource_id=${id} AND action='shared_asset.delete'`).length, 0);
    const foreign = await remove(String(row.version_id));
    assert.equal(foreign.statusCode, 409);
    assert.deepEqual(foreign.json(), { error: "asset_version_conflict" });
    await updateSharedAsset({ id, expectedVersion: 1, expectedMetadataEtag: String(asset.metadata_etag), actor: "编辑者", summary: "补充说明" });
    const edit = await app.inject({ method: "PATCH", url: url + "/classification", payload: {
      version_id: asset.version_id, expected_classification_revision: 1, classification_override: { kinds: ["document"] },
    } });
    assert.equal(edit.statusCode, 200, edit.payload);
    const result = await remove(String(asset.version_id));
    assert.equal(result.statusCode, 200, result.payload);
    assert.equal(result.json().version_id, asset.version_id);
  });

  await t.test("说明、分类更正和删除都必须等候先到的撤权事务，拒绝后不泄露版本", async () => {
    const asset = await upload("授权检查.txt", "说明原件", true);
    const root = `/shared-assets/${asset.id}`;
    const requests = [
      { method: "PATCH", url: root, payload: { expected_version: 1, expected_metadata_etag: asset.metadata_etag, summary: "拟更改" } },
      { method: "PATCH", url: root + "/classification", payload: { version_id: String(asset.version_id), expected_classification_revision: 1,
        classification_override: { kinds: ["document"] } } },
      { method: "DELETE", url: root, headers: { "x-expected-version-id": String(asset.version_id) } },
    ] as const;
    for (const request of requests) {
      await sql`UPDATE shared_asset_project_policies SET platform_enabled=true WHERE project_id=${project}`;
      let blocked = false;
      const { pending } = await sql.begin(async tx => {
        await tx`UPDATE shared_asset_project_policies SET platform_enabled=false WHERE project_id=${project}`;
        const pending = app.inject(request).then(resp => resp);
        blocked = await writerWaiting(tx);
        return { pending };
      });
      const response = await pending;
      assert.ok(blocked);
      assert.equal(response.statusCode, 403);
      assert.deepEqual(response.json(), { error: "asset_scope_forbidden" });
    }
    const [saved] = await sql`SELECT labels_json FROM shared_assets WHERE id=${String(asset.id)}`;
    assert.deepEqual(saved!.labels_json, {});
    assert.equal((await readClassification(sql, String(asset.version_id))).revision, 1);
    assert.equal((await sql`SELECT id FROM shared_assets WHERE id=${String(asset.id)} AND status='active'`).length, 1);
    assert.equal((await sql`SELECT id FROM audit_logs WHERE resource_id=${String(asset.id)} AND result='ok'`).length, 0);
  });

  await t.test("提交时只认本次登录和当前令牌权限，拒绝后保留原件且不记成功审计", async t => {
    const asset = await upload("权限变更.txt", "授权内写入");
    const [user] = await sql`INSERT INTO users(username,password_hash,password_salt) VALUES ('目录用户','','') RETURNING id`;
    const [session] = await sql`INSERT INTO user_sessions(user_id,token_prefix,token_hash,expires_at)
      VALUES (${user.id},'本次','','infinity'),(${user.id},'其他','','infinity') RETURNING id`;
    const [token] = await sql`INSERT INTO api_tokens(name,project_id,token_prefix,token_hash,scopes)
      VALUES ('目录测试',${project},'本次','',ARRAY['assets:read','assets:write']) RETURNING id`;
    const scopes = ["assets:read","assets:write"];
    const login: Actor = { type: "user", id: user.id, name: "目录用户", projectId: null, role: "operator", scopes };
    const service: Actor = { type: "api_token", id: token.id, name: "目录测试", projectId: project, scopes };
    const original = store.put.bind(store);
    const before = await files();
    t.mock.method(store, "put", async (...args: Parameters<typeof store.put>) => {
      await original(...args);
      if (actor.type === "user") await sql`UPDATE user_sessions SET revoked_at=now() WHERE id=${session.id}`;
      else await sql`UPDATE api_tokens SET scopes=ARRAY['assets:write'] WHERE id=${token.id}`;
    });
    try {
      for (const current of [login,service]) {
        actor = current;
        sessionId = actor.type === "user" ? session.id : undefined;
        const response = await app.inject({ method: "POST", url: `/shared-assets/${asset.id}/versions`,
          headers: { "content-type": "application/octet-stream", "x-expected-version": "1" },
          payload: Buffer.from("提交时已失去资格") });
        assert.equal(response.statusCode, 403, response.payload);
        assert.deepEqual(response.json(), { error: "asset_scope_forbidden" });
      }
    } finally { actor = internal; sessionId = undefined; }
    assert.deepEqual(await files(), before);
    const [unchanged] = await sql`SELECT current_version FROM shared_assets WHERE id=${String(asset.id)}`;
    assert.equal(unchanged.current_version, 1);
    assert.equal((await sql`SELECT id FROM audit_logs WHERE resource_id=${String(asset.id)} AND result='ok'`).length, 0);
  });

  await t.test("分项计数保留其他维度限制，同一文件多类型不增加总数", async () => {
    // 甲与丙分类相同。数组合并统计后仍要按文件计数，不能按分类组合去重。
    for (const [key, kinds, platform] of [
      ["甲", ["document", "api"], "ios"],
      ["乙", ["document"], "macos"],
      ["丙", ["document", "api"], "ios"],
    ] as const) {
      const asset = await upload(`分项/${key}.txt`, "相同说明");
      const res = await app.inject({ method: "PATCH", url: `/shared-assets/${asset.id}/classification`, payload: {
        version_id: asset.version_id, expected_classification_revision: 1, classification_override: {
          kinds: [...kinds], platforms: [platform],
        },
      } });
      assert.equal(res.statusCode, 200);
    }
    const path = `/projects/${project}/shared-assets?query=${encodeURIComponent("分项/")}&limit=1`;
    const read = async (query: string) => (await app.inject({ method: "GET", url: path + query })).json();
    const first = await read("&kinds=document&kinds=api");
    assert.equal(first.items.length, 1);
    assert.deepEqual(first.counts, {
      total: 3,
      kinds: { document: 3, api: 2 },
      platforms: { macos: 1, ios: 2 },
      roles: { other: 3 },
      domain_tags: {},
    });
    assert.deepEqual((await read("&platforms=ios&kinds=document")).counts, {
      total: 2,
      kinds: { document: 2, api: 2 },
      platforms: { macos: 1, ios: 2 },
      roles: { other: 2 },
      domain_tags: {},
    });
  });

  await t.test("目录分页核对整组可见版本，替换同数量的文件也会改变结果修订", async () => {
    const page = async (offset: number, limit = 1, filter = "") => {
      const query = new URLSearchParams({ query: "图册/", offset: String(offset), limit: String(limit), sort: "recent" });
      const response = await app.inject({ method: "GET", url: `/projects/${project}/shared-assets?${query}${filter}` });
      assert.equal(response.statusCode, 200);
      return response.json();
    };
    const first = await upload("图册/春.txt", "春");
    const second = await upload("图册/夏.txt", "夏");
    const start = await page(0);
    assert.match(start.result_revision, /^[0-9a-f]{64}$/);
    assert.equal(start.counts.total, 2);
    const both = await page(0, 50);
    const expected = new Map([[first.id, first.version_id], [second.id, second.version_id]]);
    const digest = createHash("sha256");
    for (const file of both.items) {
      assert.equal(file.version_id, expected.get(file.id));
      expected.delete(file.id);
      digest.update(Buffer.from(file.version_id.replaceAll("-", ""), "hex"));
    }
    assert.equal(expected.size, 0);
    assert.equal(start.result_revision, digest.digest("hex"));
    assert.deepEqual(both.counts, start.counts);
    assert.equal((await page(1)).result_revision, start.result_revision);
    assert.equal((await page(2, 10)).result_revision, start.result_revision);
    await upload("日记/秋.txt", "秋");
    await upload("图册/冬.txt", "冬", true);
    assert.equal((await page(0, 50)).result_revision, start.result_revision);
    const empty = await page(0, 10, "&platforms=harmony");
    assert.equal(empty.counts.total, 0);
    assert.equal(empty.result_revision, createHash("sha256").digest("hex"));
    await sql`UPDATE shared_assets SET status='archived' WHERE id=${String(first.id)}`;
    const removed = await page(1);
    assert.equal(removed.items.length, 0);
    assert.notEqual(removed.result_revision, start.result_revision);
    await upload("图册/新增.txt", "春");
    const replaced = await page(0);
    assert.equal(replaced.counts.total, start.counts.total);
    assert.notEqual(replaced.result_revision, start.result_revision);
    assert.equal((await page(0, 10, "&platforms=harmony")).result_revision, empty.result_revision);
    await updateSharedAsset({ id: String(second.id), actor: "验收", expectedVersion: 1, content: Buffer.from("夏至") });
    const updated = await page(1);
    assert.equal(updated.counts.total, start.counts.total);
    assert.notEqual(updated.result_revision, replaced.result_revision);
    // 同一组版本顺序改变必须换修订。
    const active = (await page(0, 10)).items;
    await sql`UPDATE shared_asset_versions SET created_at=created_at - interval '1 day' WHERE id=${active[0].version_id}`;
    const reordered = await page(0, 10);
    assert.equal(reordered.items[0].version_id, active[1].version_id);
    assert.notEqual(reordered.result_revision, updated.result_revision);
    // 单轨自动生效：上传 OpenAPI JSON 立即命中 kinds=api，并改变对应筛选组的修订。
    const apiFilter = "&kinds=api";
    const absent = await page(0, 10, apiFilter);
    const spec = await upload("图册/接口.json", JSON.stringify({ openapi: "3.1.0", info: { title: "图册", version: "1" }, paths: {} }));
    const matched = await page(0, 10, apiFilter);
    assert.deepEqual(matched.items.map((item: { id: string }) => item.id), [spec.id]);
    assert.equal(matched.items[0].classification.source, "auto");
    assert.notEqual(matched.result_revision, absent.result_revision);
    assert.equal((await page(0, 10, "&platforms=harmony")).result_revision, empty.result_revision);
    await upload("图册/补录.txt", "冬");
    assert.equal((await page(1, 10, apiFilter)).result_revision, matched.result_revision);
  });

  await t.test("同一时刻创建的文件按资产标识稳定分页，末页、非整页偏移和空页共用整组修订", async () => {
    const expected: { id: string; version_id: string }[] = [];
    for (let i = 0; i < 7; i++) {
      const file = await upload(`同刻/${i}.md`, "# 标题\n\n正文");
      expected.push({ id: String(file.id), version_id: String(file.version_id) });
    }
    await sql`UPDATE shared_asset_versions SET created_at=now() WHERE id IN ${sql(expected.map(f => f.version_id))}`;
    expected.sort((a, b) => a.id < b.id ? 1 : a.id > b.id ? -1 : 0);
    const digest = createHash("sha256");
    for (const file of expected) digest.update(Buffer.from(file.version_id.replaceAll("-", ""), "hex"));
    const revision = digest.digest("hex");
    for (const filter of ["", "&kinds=document"]) {
      for (const offset of [0, 1, 3, 6, 7, 9950]) {
        const query = new URLSearchParams({ query: "同刻/", limit: "3", offset: String(offset), sort: "recent" });
        const response = await app.inject({ method: "GET", url: `/projects/${project}/shared-assets?${query}${filter}` });
        assert.equal(response.statusCode, 200);
        const { items, counts, result_revision } = response.json();
        assert.equal(counts.total, expected.length);
        assert.equal(result_revision, revision);
        assert.deepEqual(items.map(({ id, version_id }: typeof expected[number]) => ({ id, version_id })),
          expected.slice(offset, offset + 3));
      }
    }
  });

  await t.test("条件写入落空时返回最新分类修订，不回传调用者提供的旧值", async () => {
    const id = String(row.version_id);
    const stale = await readClassification(sql, id);
    const change = {
      version_id: id,
      expected_classification_revision: stale.revision,
      classification_override: { kinds: ["document" as const] },
    };
    const latest = await saveClassification(sql, id, change, stale);
    await assert.rejects(saveClassification(sql, id, change, stale), error =>
      error instanceof AssetConflict && error.message === "asset_classification_conflict" &&
      error.details.classification_revision === latest.revision);
  });

  await t.test("线程内存超限只记一次，保留原件", async () => {
    let failed: Worker | undefined;
    t.after(async () => { await failed?.terminate(); });
    const failure = Object.assign(new Error("模拟工作线程内存耗尽"), { code: "ERR_WORKER_OUT_OF_MEMORY" });
    t.mock.method(Worker.prototype, "postMessage", function (this: Worker) {
      failed = this;
      queueMicrotask(() => this.emit("error", failure));
    }, { times: 1 });
    const file = await upload("超限说明.md", "# 示例\n\n正文");
    const id = String(file.version_id);
    const initial = await readClassification(sql, id);
    assert.equal(initial.observations.evidence, "limit");
    assert.equal(initial.source, "auto");
    const original = await app.inject({ method: "GET", url: `/shared-assets/${file.id}/content` });
    assert.equal(original.statusCode, 200);
    assert.equal(original.body, "# 示例\n\n正文");
    const next = await upload("普通说明.md", "# 说明\n\n下一份");
    assert.equal((await readClassification(sql, String(next.version_id))).observations.evidence, "markdown");
  });

  await t.test("依据不一致未自动归类，人工覆盖后生效且恢复自动清零", async () => {
    const content = JSON.stringify({
      openapi: "3.0.1", info: { title: "鲜花", version: "1" }, paths: {},
      resourceLogs: [{ scopeLogs: [{ logRecords: [{ timeUnixNano: "1735689600000000000", severityNumber: 9, body: { stringValue: "ok" } }] }] }],
    });
    const file = await upload("说明清单.json", content);
    const id = String(file.version_id);
    const initial = await readClassification(sql, id);
    assert.equal(initial.observations.evidence, "conflict");
    assert.equal(initial.observations.format, "json");
    assert.equal(initial.source, "auto");
    assert.deepEqual(initial.kinds, []);
    const corrected = await app.inject({ method: "PATCH", url: `/shared-assets/${file.id}/classification`, payload: {
      version_id: id, expected_classification_revision: initial.revision,
      classification_override: { kinds: ["api"] },
    } });
    assert.equal(corrected.statusCode, 200, corrected.payload);
    assert.equal(corrected.json().classification.source, "manual");
    assert.deepEqual(corrected.json().classification.kinds, ["api"]);
    const detail = (await app.inject({ method: "GET", url: `/shared-assets/${file.id}` })).json();
    assert.equal(detail.version_id, id);
    assert.equal(detail.content_sha256, file.content_sha256);
    assert.equal(detail.metadata_etag, file.metadata_etag);
    assert.equal(detail.classification.observations.evidence, "conflict");
    assert.deepEqual(detail.classification.kinds, ["api"]);
    const restored = await app.inject({ method: "PATCH", url: `/shared-assets/${file.id}/classification`, payload: {
      version_id: id, expected_classification_revision: detail.classification.revision,
      classification_override: null,
    } });
    assert.equal(restored.statusCode, 200, restored.payload);
    assert.equal(restored.json().classification.source, "auto");
    assert.deepEqual(restored.json().classification.kinds, []);
    assert.equal(restored.json().classification.manual_override, null);
  });

  await t.test("单轨自动识别直接可查，人工覆盖后即时生效并保留版本", async (sub) => {
    sub.after(() => { actor = internal; });
    const samples = (await classificationSamples()).filter((row) => row.split === "留出");
    const projects = new Map<string, string>();
    const files = new Map<string, { id: string; version: string }>();
    for (const sample of samples) {
      if (!projects.has(sample.project)) {
        const owner = randomUUID();
        await sql`INSERT INTO projects (id, name) VALUES (${owner}, ${sample.project})`;
        projects.set(sample.project, owner);
      }
      const file = await createSharedAsset({
        scope: "project", projectId: projects.get(sample.project)!, origin: "human", actor: "模拟成员",
        key: sample.id, bytes: sample.bytes, contentType: "application/octet-stream",
      });
      files.set(sample.id, { id: String(file.id), version: String(file.version_id) });
    }
    const check = async (name: string, filter: string, ...matches: string[]) => {
      const owner = projects.get(name)!;
      actor = { ...internal, projectId: owner };
      const res = await app.inject({ method: "GET", url: `/projects/${owner}/shared-assets?limit=10&${filter}` });
      assert.equal(res.statusCode, 200, filter);
      const { items, counts } = res.json();
      const versions = items.map((item: { version_id: string }) => item.version_id);
      assert.deepEqual(versions.sort(), matches.map(key => files.get(key)!.version).sort(), filter);
      assert.equal(counts.total, matches.length, filter);
    };
    await check("展览", "kinds=api", "藏品接口");
    await check("步行", "platforms=ios", "步行版", "路线版");
    await check("步行", "platforms=android", "街区版");
    await check("步行", "platforms=harmony", "鸿蒙版");
    await check("花房", "kinds=firmware&platforms=linux", "固件镜像");
    await check("订花", "kinds=package&platforms=linux", "可执行程序");
    await check("展览", "kinds=source", "展品页面");
    await check("展览", "kinds=dataset", "展签清单");
    await check("花房", "kinds=dataset", "采集记录");
    await check("订花", "kinds=log", "库存记录");
    // 人工覆盖边界样本后立即按新分类命中。
    const unknown = files.get("未知图块")!;
    actor = { ...internal, projectId: projects.get("花房")! };
    const overrideRes = await app.inject({ method: "PATCH", url: `/shared-assets/${unknown.id}/classification`, payload: {
      version_id: unknown.version, expected_classification_revision: 1,
      classification_override: { kinds: ["firmware"], platforms: ["linux"] },
    } });
    assert.equal(overrideRes.statusCode, 200, overrideRes.payload);
    assert.equal(overrideRes.json().classification.source, "manual");
    await check("花房", "kinds=firmware&platforms=linux", "固件镜像", "未知图块");
  });

  await t.test("适用平台支持 harmony 更正与目录筛选计数", async () => {
    const asset = await upload("鸿蒙/应用说明.txt", "HarmonyOS 样本");
    const edit = await app.inject({ method: "PATCH", url: `/shared-assets/${asset.id}/classification`, payload: {
      version_id: asset.version_id, expected_classification_revision: 1,
      classification_override: { platforms: ["harmony"] },
    } });
    assert.equal(edit.statusCode, 200, edit.payload);
    assert.equal(edit.json().classification.source, "manual");
    assert.deepEqual(edit.json().classification.platforms, ["harmony"]);
    const baseUrl = `/projects/${project}/shared-assets?query=${encodeURIComponent("鸿蒙/")}`;
    const matched = await app.inject({ method: "GET", url: `${baseUrl}&platforms=harmony` });
    assert.equal(matched.statusCode, 200, matched.payload);
    const body = matched.json();
    assert.deepEqual(body.items.map((item: { id: string }) => item.id), [asset.id]);
    assert.equal(body.counts.total, 1);
    assert.equal(body.counts.platforms.harmony, 1);
    const other = await app.inject({ method: "GET", url: `${baseUrl}&platforms=ios` });
    assert.equal(other.statusCode, 200, other.payload);
    assert.equal(other.json().items.length, 0);
    assert.equal(other.json().counts.total, 0);
    assert.equal(other.json().counts.platforms.harmony, 1);
  });
});
