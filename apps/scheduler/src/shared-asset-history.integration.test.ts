import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import postgres from "postgres";

function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

const base = process.env.TEST_DATABASE_URL;
test("共享资产按消息固定版本只读查阅", { skip: !base && "需要 TEST_DATABASE_URL" }, async (t) => {
  const admin = postgres(base!, { max: 1 });
  const name = `asset_history_${randomUUID().replaceAll("-", "")}`;
  const dir = await mkdtemp(join(tmpdir(), "asset-history-"));
  const url = new URL(base!);
  url.pathname = `/${name}`;
  await admin`CREATE DATABASE ${admin(name)}`;
  const limit = 8 * 1024 * 1024;
  Object.assign(process.env, {
    DEEPSONAR_SHARED_ASSET_MAX_FILE_BYTES: String(limit),
    DATABASE_URL: url.href, AGENT_MODE: "fake", BLOB_DIR: dir, BLOB_STORE: "fs", DEEPSONAR_AUTH_REQUIRED: "true",
  });
  const { sql, migrate } = await import("./db.js");
  const { default: Fastify } = await import("fastify");
  const app = Fastify();
  t.after(async () => {
    await app.close();
    await sql.end({ timeout: 5 });
    await admin`DROP DATABASE ${admin(name)}`;
    await admin.end();
    await rm(dir, { recursive: true, force: true });
  });
  await migrate();
  const { authHook, generateToken } = await import("./auth.js");
  const { registerRoutes } = await import("./routes.js");
  const { createHumanMessage } = await import("./domains/canvas/human-messages.js");
  const { createSharedAsset, updateSharedAsset, SHARED_ASSET_PREVIEW_MAX_BYTES } = await import("./domains/shared-assets/index.js");
  const { getSharedAssetBlobStore, LocalBlobStore } = await import("./blob-store/index.js");
  app.addHook("onRequest", authHook);
  await app.register((await import("@fastify/websocket")).default);
  registerRoutes(app);
  await app.ready();

  const project = randomUUID(), other = randomUUID(), canvas = randomUUID(), job = randomUUID(), node = randomUUID();
  await sql`INSERT INTO projects(id,name) VALUES (${project},'甲'), (${other},'乙')`;
  await sql`INSERT INTO canvases(id,project_id,title) VALUES (${canvas},${project},'附件复查')`;
  await sql`INSERT INTO jobs(id,project_id,canvas_id,type,status,agent_snapshot_json)
    VALUES (${job},${project},${canvas},'explore','running','{}')`;
  await sql`INSERT INTO canvas_nodes(id,canvas_id,node_type,title,job_id) VALUES (${node},${canvas},'job','收件人',${job})`;

  const token = async (projectId: string, scopes: string[]) => {
    const key = generateToken();
    await sql`INSERT INTO api_tokens(name,project_id,token_prefix,token_hash,scopes)
      VALUES (${randomUUID()},${projectId},${key.prefix},${key.hash},${scopes})`;
    return { authorization: `Bearer ${key.plaintext}` };
  };
  const scopes = ["tasks:read", "assets:read", "assets:write"];
  const owner = await token(project, scopes), outsider = await token(other, scopes);
  const get = (url: string, headers = owner) => app.inject({ method: "GET", url, headers });
  const putFile = async (key: string, bytes: Buffer, platform = false) => {
    const row = await createSharedAsset({
      key, bytes, scope: platform ? "platform" : "project", projectId: platform ? null : project,
      actor: "文件上传者", origin: "human", contentType: key.endsWith(".bin") ? "application/octet-stream" : "text/plain",
    });
    return { id: String(row.id), version: String(row.version_id), sha: String(row.content_sha256),
      etag: String(row.metadata_etag), current: `/shared-assets/${row.id}` };
  };
  const messages = `/canvases/${canvas}/messages`;
  const attach = async (version: string) => {
    const id = randomUUID();
    await createHumanMessage({
      id, canvasId: canvas, target: { kind: "job", node_id: node }, body: "查看当时的文件", attachmentVersionIds: [version],
    });
    return { id, path: `${messages}/${id}/attachments/${version}` };
  };
  const checkDenied = async (path: string, status: number, error?: string, headers = owner) => {
    for (const kind of ["preview", "content"]) {
      const res = await get(`${path}/${kind}`, headers);
      assert.equal(res.statusCode, status, `${path}/${kind}${res.payload.slice(0, 120)}`);
      if (error) assert.equal(res.json().error, error);
      assert.equal(res.json().content, undefined);
      assert.equal(res.headers["content-disposition"], undefined);
    }
  };
  const original = Buffer.from("原件第一版");
  const file = await putFile("notes/review.txt", original);
  const ref = await attach(file.version);
  await t.test("启动准备中仍按项目与当前资料权限读取原附件", async () => {
    const { startupConsoleFixture } = await import("./startup-console.fixture.js");
    const warming = await startupConsoleFixture();
    try {
      const limited = await token(project, ["tasks:read", "assets:read"]);
      const url = ref.path + "/content";
      assert.equal((await warming.inject({ url })).statusCode, 401);
      assert.deepEqual((await warming.inject({ url, headers: limited })).rawPayload, original);
      await sql`UPDATE api_tokens SET scopes=${["tasks:read"]} WHERE project_id=${project} AND NOT ('assets:write'=ANY(scopes))`;
      for (const headers of [limited, outsider]) {
        for (const kind of ["preview", "content"]) {
          const denied = await warming.inject({ url: ref.path + "/" + kind, headers });
          assert.equal(denied.statusCode, 403);
          assert.ok(!denied.rawPayload.includes(original));
        }
      }
    } finally { await warming.close(); }
  });

  const secondCanvas = randomUUID(), secondNode = randomUUID(), secondJob = randomUUID(), secondMessage = randomUUID();
  await sql`INSERT INTO canvases(id,project_id,title) VALUES (${secondCanvas},${project},'第二份归档')`;
  await sql`INSERT INTO jobs(id,project_id,canvas_id,type,status,agent_snapshot_json)
    VALUES (${secondJob},${project},${secondCanvas},'report','running','{}')`;
  await sql`INSERT INTO canvas_nodes(id,canvas_id,node_type,title,job_id)
    VALUES (${secondNode},${secondCanvas},'job','文档接收',${secondJob})`;
  await createHumanMessage({ id: secondMessage, canvasId: secondCanvas, target: { kind: "job", node_id: secondNode },
    body: "检查同版原件", attachmentVersionIds: [file.version] });

  await t.test("消息列表、发送和附件统一沿用管理端点的画布 UUID 校验", async () => {
    const textId = "history-" + canvas;
    await sql`INSERT INTO canvases(id,project_id,title) VALUES (${textId},${project},'文本画布')`;
    const headers = await token(project, ["tasks:read", "tasks:write", "assets:read"]);
    const path = messages.replace(canvas, textId);
    const attachment = ref.path.replace(canvas, textId);
    for (const url of [path, attachment + "/preview", attachment + "/content"]) {
      const response = await get(url, headers);
      assert.equal(response.statusCode, 400);
      assert.equal(response.json().error_code, "INVALID_ID");
    }
    const send = await app.inject({ method: "POST", url: path, headers, payload: {} });
    assert.equal(send.statusCode, 400);
    assert.equal(send.json().error_code, "INVALID_ID");
    for (const id of [ref.id, file.version]) await checkDenied(ref.path.replace(id, "bad-id"), 400);
  });

  await t.test("目录更正不更换原消息的附件，也不改投递、确认或历史说明", async () => {
    const snapshot = async () => {
      const [stored] = await sql`SELECT delivery_status,delivered_at,acknowledged_at,ack_summary
        FROM human_messages WHERE id=${ref.id}`;
      const message = (await get(messages)).json().items.find((item: { id: string }) => item.id === ref.id);
      return { stored, attachments: message.attachments, preview: (await get(ref.path+"/preview")).json() };
    };
    const before = await snapshot();
    const result = await app.inject({ method: "PATCH", url: file.current+"/classification", headers: owner,
      payload: { version_id: file.version, expected_classification_revision: 1,
        classification_changes: { domains: { add: ["mobile", "web"], remove: [] } } } });
    assert.equal(result.statusCode, 200, result.payload);
    assert.equal(result.json().classification.revision, 2);
    assert.deepEqual(await snapshot(), before);
    assert.equal("classification" in before.attachments[0], false);
    assert.equal("labels_json" in before.attachments[0], false);
  });

  await t.test("01–02 原消息保留第一版，目录只读当前版，不能拼接未引用的版本", async () => {
    const updated = await updateSharedAsset({ id: file.id, expectedVersion: 1, expectedMetadataEtag: file.etag,
      actor: "编辑者", content: "目录第二版", summary: "当前目录说明", labels: { group: "当前标签" } });
    const relabeled = await updateSharedAsset({ id: file.id, expectedVersion: 2, expectedMetadataEtag: String(updated.metadata_etag),
      actor: "编辑者", summary: "更新后的说明", labels: { group: "更新后的标签" } });
    assert.equal(relabeled.version, 2);
    assert.equal(relabeled.version_id, updated.version_id);
    const preview = await get(`${ref.path}/preview`);
    assert.equal(preview.statusCode, 200, preview.payload);
    assert.deepEqual(preview.json(), {
      filename: "review.txt", version_id: file.version, version: 1, content_sha256: file.sha,
      content_type: "text/plain", total_bytes: original.length, previewable: true, format: "text",
      truncated: false, preview_bytes: original.length, reason: null, content: original.toString(),
    });
    const download = await get(`${ref.path}/content`);
    assert.deepEqual(download.rawPayload, original);
    assert.equal(download.headers["x-shared-asset-version-id"], file.version);
    assert.match(String(download.headers["content-disposition"]), /review\.txt/);
    assert.equal(download.headers["cache-control"], "no-store");
    assert.equal((await get(`${file.current}/preview`)).json().content, "目录第二版");
    const currentDownload = await get(`${file.current}/content`);
    assert.equal(currentDownload.payload, "目录第二版");
    assert.equal(currentDownload.headers["x-shared-asset-version-id"], updated.version_id);
    for (const id of [canvas, ref.id, file.version]) {
      await checkDenied(ref.path.replace(id, id === file.version ? String(updated.version_id) : randomUUID()), 404);
    }
    const [message] = await sql`SELECT delivery_status FROM human_messages WHERE id=${ref.id}`;
    assert.equal(message.delivery_status, "planned");
  });

  await t.test("同项目两条任务消息复用一版，更正和升版后仍分别核对原引用", async () => {
    const second = `/canvases/${secondCanvas}/messages/${secondMessage}/attachments/${file.version}`;
    for (const path of [ref.path, second]) {
      const res = await get(path + "/content");
      assert.equal(res.statusCode, 200);
      assert.equal(res.headers["x-shared-asset-version-id"], file.version);
      assert.deepEqual(res.rawPayload, original);
    }
    await checkDenied(second.replace(secondMessage, ref.id), 404);
    await checkDenied(second.replace(secondCanvas, canvas), 404);
    const [bindings] = await sql`SELECT count(*)::int AS refs,count(DISTINCT version_id)::int AS versions
      FROM human_message_attachments WHERE message_id IN (${ref.id},${secondMessage})`;
    assert.equal(bindings.refs, 2);
    assert.equal(bindings.versions, 1);
  });

  await t.test("03–04 读取同时要求两项权限，同内容跨项目也不授权", async () => {
    const limited = await token(project, ["tasks:read", "assets:read"]);
    assert.equal((await get(`${ref.path}/preview`, limited)).statusCode, 200);
    await sql`UPDATE api_tokens SET scopes=${["tasks:read"]} WHERE project_id=${project} AND NOT ('assets:write'=ANY(scopes))`;
    assert.equal((await get(messages, limited)).statusCode, 200);
    await checkDenied(ref.path, 403, undefined, limited);
    await checkDenied(ref.path, 403, undefined, await token(project, ["assets:read"]));
    await createSharedAsset({ scope: "project", projectId: other, key: "review.txt", bytes: original,
      actor: "乙", origin: "human", contentType: "text/plain" });
    await checkDenied(ref.path, 403, undefined, outsider);
    await checkDenied(file.current, 403, "asset_scope_forbidden", outsider);
  });

  await t.test("05 平台开关按项目即时生效，拒绝时不透露隔离状态", async () => {
    const platform = await putFile("platform.txt", original, true);
    await sql`INSERT INTO shared_asset_project_policies (project_id,platform_enabled) VALUES (${project},true),(${other},true)`;
    assert.equal((await get(`${platform.current}/content`)).statusCode, 200);
    await sql`UPDATE shared_asset_project_policies SET platform_enabled=false WHERE project_id=${project}`;
    await checkDenied(platform.current, 403, "asset_scope_forbidden");
    assert.equal((await get(`${platform.current}/content`, outsider)).statusCode, 200);
    await sql`UPDATE shared_assets SET status='quarantined' WHERE id=${platform.id}`;
    await checkDenied(platform.current, 403, "asset_scope_forbidden");
    await checkDenied(platform.current, 409, "asset_quarantined", outsider);
  });

  await t.test("06 隔离整份资产，有无引用都不能归档或删除", async () => {
    const unused = await putFile("unused.txt", original);
    const outsiderResponse = (await get(`${ref.path}/preview`, outsider)).payload;
    await sql`UPDATE shared_assets SET status='quarantined' WHERE id IN (${file.id},${unused.id})`;
    const catalog = await get(`/projects/${project}/shared-assets`);
    assert.deepEqual(catalog.json().items, []);
    await checkDenied(ref.path, 409, "asset_quarantined");
    assert.equal((await get(`${ref.path}/preview`, outsider)).payload, outsiderResponse);
    await checkDenied(file.current, 403, "asset_scope_forbidden", outsider);
    for (const asset of [file, unused]) {
      await checkDenied(asset.current, 409, "asset_quarantined");
      assert.equal((await get(asset.current)).statusCode, 409);
      for (const method of ["POST", "DELETE"] as const) {
        const result = await app.inject({ method, url: asset.current + (method === "POST" ? "/archive" : ""),
          headers: method === "POST" ? owner : { ...owner, "x-expected-version-id": asset.version } });
        assert.equal(result.statusCode, 409, result.payload);
        assert.equal(result.json().error, "asset_quarantined");
        const [row] = await sql`SELECT status,archived_at FROM shared_assets WHERE id=${asset.id}`;
        assert.equal(row.status, "quarantined");
        assert.equal(row.archived_at, null);
      }
    }
    await checkDenied(ref.path, 409, "asset_quarantined");
  });

  await t.test("07 主动归档与带引用删除只保留原消息的读取入口", async () => {
    for (const method of ["POST", "DELETE"] as const) {
      const archived = await putFile(`${method}.txt`, original);
      const pinned = await attach(archived.version);
      let current = archived.version;
      if (method === "DELETE") {
        const next = await updateSharedAsset({ id: archived.id, expectedVersion: 1, expectedMetadataEtag: archived.etag,
          actor: "编辑者", content: "新原件" });
        current = String(next.version_id);
        const stale = await app.inject({ method, url: archived.current, headers: { ...owner, "x-expected-version-id": archived.version } });
        assert.equal(stale.statusCode, 409, stale.payload);
        assert.deepEqual(stale.json(), { error: "asset_version_conflict" });
        assert.equal((await get(archived.current + "/content")).payload, "新原件");
        assert.deepEqual((await get(pinned.path + "/content")).rawPayload, original);
      }
      const result = await app.inject({ method, url: archived.current + (method === "POST" ? "/archive" : ""),
        headers: method === "POST" ? owner : { ...owner, "x-expected-version-id": current } });
      assert.equal(result.statusCode, 200, result.payload);
      if (method === "DELETE") {
        assert.equal(result.json().mode, "archived");
        assert.equal(result.json().version_id, current);
      }
      await checkDenied(archived.current, 409, "asset_archived");
      assert.equal((await get(archived.current)).statusCode, 409);
      assert.equal((await get(`${pinned.path}/preview`)).json().version_id, archived.version);
      assert.deepEqual((await get(`${pinned.path}/content`)).rawPayload, original);
      await assert.rejects(attach(archived.version), /active project/);
    }
  });

  await t.test("读取期间进入隔离，当前和原消息均在交付前停止", async (ctx) => {
    const bytes = Buffer.from("交付前复核");
    const sample = await putFile("during-read.txt", bytes);
    const pinned = await attach(sample.version);
    const store = getSharedAssetBlobStore();
    assert.ok(store instanceof LocalBlobStore);
    const read = ctx.mock.method(store, "readStream", async function* () {
      yield bytes.subarray(0, 2);
      await sql`UPDATE shared_assets SET status='quarantined' WHERE id=${sample.id}`;
      yield bytes.subarray(2);
    });
    for (const path of [sample.current, pinned.path]) {
      for (const kind of ["preview", "content"]) {
        await sql`UPDATE shared_assets SET status='active' WHERE id=${sample.id}`;
        const response = await get(`${path}/${kind}`);
        assert.equal(response.statusCode, 409);
        assert.equal(response.json().error, "asset_quarantined");
        assert.equal(response.headers["content-disposition"], undefined);
        assert.doesNotMatch(response.payload, /交付前复核/);
      }
    }
    assert.equal(read.mock.callCount(), 4);
  });

  await t.test("读取时目录换版会停止通用交付，原消息仍然能取回固定版", async (ctx) => {
    const bytes = Buffer.from("当时的版本");
    const sample = await putFile("during-update.txt", bytes);
    const pinned = await attach(sample.version);
    const store = getSharedAssetBlobStore();
    assert.ok(store instanceof LocalBlobStore);
    const read = ctx.mock.method(store, "readStream", async function* () {
      yield bytes;
      await updateSharedAsset({ id: sample.id, expectedVersion: 1, expectedMetadataEtag: sample.etag,
        actor: "编辑者", content: "最新版本" });
    });
    const response = await get(sample.current + "/content");
    assert.equal(response.statusCode, 409);
    assert.equal(response.json().error, "asset_version_conflict");
    assert.equal(response.headers["content-disposition"], undefined);
    read.mock.restore();
    assert.deepEqual((await get(pinned.path + "/content")).rawPayload, bytes);
    assert.equal((await get(sample.current + "/preview")).json().content, "最新版本");
  });

  await t.test("客户端在暂存期间中止下载，存储流收到取消并释放后续名额", { timeout: 15_000 }, async (ctx) => {
    const file = await putFile("aborted.txt", Buffer.from("取消下载"));
    const store = getSharedAssetBlobStore();
    assert.ok(store instanceof LocalBlobStore);
    const address = await app.listen({ host: "127.0.0.1", port: 0 });
    const started = barrier(), stopped = barrier();
    const read = ctx.mock.method(store, "readStream", async function* (_key: string, signal: AbortSignal) {
      yield Buffer.from("取消");
      started.resolve();
      if (!signal.aborted) await new Promise<void>(done => signal.addEventListener("abort", () => done(), { once: true }));
      stopped.resolve();
    });
    const controller = new AbortController();
    const download = fetch(address + file.current + "/content", { headers: owner, signal: controller.signal });
    await Promise.race([started.promise, download.then(() => assert.fail("提前返回了不完整的原件"))]);
    controller.abort();
    await assert.rejects(download, { name: "AbortError" });
    await stopped.promise;
    read.mock.restore();
    assert.equal((await get(file.current + "/preview")).json().content, "取消下载");
  });

  await t.test("接近文件上限的并发查阅只读取一次，满载时不进入存储", { timeout: 20_000 }, async (ctx) => {
    const { MAX_CONCURRENT_ASSET_READS: slots } = await import("./domains/shared-assets/verified-read.js");
    const large = Buffer.alloc(limit - 1, 65);
    large[large.length - 1] = 90;
    const sample = await putFile("large.txt", large);
    const pinned = await attach(sample.version);
    const store = getSharedAssetBlobStore();
    assert.ok(store instanceof LocalBlobStore);
    const originalRead = store.readStream.bind(store);
    const entered = barrier();
    const release = barrier();
    let count = 0;
    const read = ctx.mock.method(store, "readStream", async function* (key: string, signal: AbortSignal) {
      if (++count === slots) entered.resolve();
      await release.promise;
      for await (const chunk of originalRead(key, signal)) {
        assert.ok(chunk.byteLength <= 64 * 1024);
        yield chunk;
      }
    });
    const whole = ctx.mock.method(store, "get", async () => { throw new Error("不得读取整件缓冲"); });
    const pending = Array.from({ length: slots }, (_, i) =>
      get((i % 2 ? pinned.path : sample.current) + (i < 2 ? "/preview" : "/content")).then(r => r));
    try {
      await Promise.race([entered.promise, Promise.all(pending).then(() => assert.fail("没有以流式方式读取"))]);
      const busy = await get(pinned.path + "/preview");
      assert.equal(busy.statusCode, 503);
      assert.equal(busy.json().error, "asset_read_busy");
      assert.equal(busy.headers["retry-after"], "1");
      const details = await get(sample.current);
      assert.equal(details.statusCode, 200, details.payload);
      assert.equal(details.json().version_id, sample.version);
      assert.equal("content" in details.json() || "blob_uri" in details.json(), false);
      assert.equal(read.mock.callCount(), slots);
    } finally {
      release.resolve();
    }
    const results = await Promise.all(pending);
    for (const [index, response] of results.entries()) {
      assert.equal(response.statusCode, 200);
      if (index < 2) {
        assert.equal(response.json().preview_bytes, SHARED_ASSET_PREVIEW_MAX_BYTES);
        assert.equal(response.json().truncated, true);
        assert.equal(response.json().total_bytes, large.byteLength);
      } else {
        assert.equal(response.headers["content-length"], String(large.byteLength));
        assert.deepEqual(response.rawPayload, large);
      }
    }
    assert.equal(read.mock.callCount(), slots);
    assert.equal(whole.mock.callCount(), 0);
    assert.equal((await get(pinned.path + "/preview")).statusCode, 200);
  });

  await t.test("08–10 对原件全量校验，存储恢复后仍取原版，预览按字符截断", async (ctx) => {
    const bytes = Buffer.from("验".repeat(Math.ceil(SHARED_ASSET_PREVIEW_MAX_BYTES / 3)) + "尾");
    const long = await putFile("long.txt", bytes);
    const pinned = await attach(long.version);
    const store = getSharedAssetBlobStore();
    assert.ok(store instanceof LocalBlobStore);
    for (const path of [long.current, pinned.path]) {
      const preview = (await get(`${path}/preview`)).json();
      assert.equal(preview.truncated, true);
      assert.equal(preview.content, "验".repeat(Math.floor(SHARED_ASSET_PREVIEW_MAX_BYTES / 3)));
      assert.deepEqual((await get(`${path}/content`)).rawPayload, bytes);
    }
    await sql`UPDATE human_message_attachments SET bytes=bytes+1 WHERE message_id=${pinned.id}`;
    await checkDenied(pinned.path, 409, "asset_integrity_mismatch");
    await sql`UPDATE human_message_attachments SET bytes=bytes-1,content_sha256=${file.sha} WHERE message_id=${pinned.id}`;
    await checkDenied(pinned.path, 409, "asset_integrity_mismatch");
    await sql`UPDATE human_message_attachments SET content_sha256=${long.sha} WHERE message_id=${pinned.id}`;
    const altered = Buffer.from(bytes);
    altered[altered.length - 1] ^= 1;
    for (const bad of [bytes.subarray(0, -1), altered, Buffer.concat([bytes, Buffer.from("!")]), null]) {
      const read = ctx.mock.method(store, "readStream", async function* () {
        yield bytes.subarray(0, SHARED_ASSET_PREVIEW_MAX_BYTES);
        if (!bad) throw new Error("临时存储错误，不能暴露内部路径");
        yield bad.subarray(SHARED_ASSET_PREVIEW_MAX_BYTES);
      });
      for (const path of [long.current, pinned.path]) {
        await checkDenied(path, bad ? 409 : 503, bad ? "asset_integrity_mismatch" : "asset_unavailable");
      }
      read.mock.restore();
    }
    assert.deepEqual((await get(`${pinned.path}/content`)).rawPayload, bytes);
    const [audit] = await sql`SELECT after_json FROM audit_logs WHERE resource_id=${long.id}
      AND result='error' AND error_code='asset_integrity_mismatch' LIMIT 1`;
    assert.ok(audit);
    assert.doesNotMatch(JSON.stringify(audit), /验验/);
    const binary = Buffer.from([0, 1, 255]);
    const bin = await putFile("archive.bin", binary);
    const attachment = await attach(bin.version);
    for (const path of [bin.current, attachment.path]) {
      const preview = (await get(`${path}/preview`)).json();
      assert.equal(preview.previewable, false);
      assert.equal(preview.content, null);
      assert.deepEqual((await get(`${path}/content`)).rawPayload, binary);
    }
  });
});
