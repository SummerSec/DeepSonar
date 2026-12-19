import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs, { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test from "node:test";
import postgres from "postgres";
import { objectKeyFor } from "../blob-store/keys.js";

const base = process.env.TEST_DATABASE_URL;
// 可选本地实服复验。每次只操作新建的随机桶，不采用开发环境中的存储配置或默认凭据。
async function testStores(t: import("node:test").TestContext, root: string, sourceUrl: string, targetUrl: string) {
  const endpoint = process.env.TEST_HISTORY_S3_ENDPOINT;
  if (!endpoint) return { source: { BLOB_STORE: "fs" }, target: { BLOB_STORE: "fs" }, returned: { BLOB_STORE: "fs" } };
  assert.match(endpoint, /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/, "历史复验只连接本机独立 S3 测试服务");
  const { TEST_HISTORY_S3_ACCESS_KEY: accessKeyId, TEST_HISTORY_S3_SECRET_KEY: secretAccessKey } = process.env;
  assert.ok(accessKeyId && secretAccessKey, "请提供本轮测试服务独立的访问标识和密钥");
  const { S3Client, CreateBucketCommand, ListObjectsV2Command, GetObjectCommand, PutObjectCommand, DeleteObjectCommand, DeleteBucketCommand } =
    await import("@aws-sdk/client-s3");
  const client = new S3Client({ endpoint, region: "us-east-1", forcePathStyle: true, credentials: { accessKeyId, secretAccessKey } });
  const buckets: string[] = [];
  t.after(async () => {
    try {
      const cleaned = await Promise.allSettled(buckets.map(async Bucket => {
        const page = await client.send(new ListObjectsV2Command({ Bucket }));
        assert.ok(!page.IsTruncated, "测试桶内对象数量超出预期，保留现场");
        for (const item of page.Contents ?? []) await client.send(new DeleteObjectCommand({ Bucket, Key: item.Key }));
        await client.send(new DeleteBucketCommand({ Bucket }));
      }));
      for (const result of cleaned) if (result.status === "rejected") throw result.reason;
    } finally { client.destroy(); }
  });
  async function prepare(name: string) {
    const Bucket = `ds-history-${name}-${randomUUID()}`;
    await client.send(new CreateBucketCommand({ Bucket }));
    buckets.push(Bucket);
    return {
      BLOB_STORE: "s3", BLOB_S3_ENDPOINT: endpoint, BLOB_S3_REGION: "us-east-1", BLOB_S3_FORCE_PATH_STYLE: "true",
      BLOB_S3_BUCKET: Bucket, BLOB_S3_PREFIX: "history", BLOB_S3_CACHE_DIR: join(root, name + "-cache"),
      BLOB_S3_ACCESS_KEY_ID: accessKeyId, BLOB_S3_SECRET_ACCESS_KEY: secretAccessKey, BLOB_S3_SESSION_TOKEN: "",
    };
  }
  const source = await prepare("source"), target = await prepare("target"), returned = await prepare("return");
  async function registered(url: string) {
    const db = postgres(url, { max: 1 });
    try {
      return await db`SELECT DISTINCT a.project_id,b.blob_uri,b.content_sha256,b.bytes
        FROM shared_assets a JOIN shared_asset_versions v ON v.asset_id=a.id
        JOIN shared_asset_blobs b ON b.content_sha256=v.content_sha256`;
    } finally { await db.end(); }
  }
  async function verifyTransfer(files: Map<string, Buffer>, include: boolean, localHash: string, sourceProject: string) {
    const original = await registered(sourceUrl);
    const received = await registered(targetUrl);
    const expected = new Set([...files].filter(([key]) => key.startsWith("originals/"))
      .map(([, value]) => createHash("sha256").update(value).digest("hex")));
    const current = createHash("sha256").update("目录新版").digest("hex");
    assert.ok(expected.size > 0 && !expected.has(current), "未被引用的新版不得进入项目包");
    // 回传使用来源库里的新项目和独立空桶。同一对象可以被多个项目或版本引用。
    async function check(store: typeof source, rows: typeof original[number][], wanted: Set<string>) {
      const Bucket = store.BLOB_S3_BUCKET;
      const byKey = new Map(rows.map(r => [objectKeyFor(store.BLOB_S3_PREFIX, r.blob_uri), r]));
      assert.deepEqual(new Set(rows.map(r => r.content_sha256)), wanted, "库内登记范围不一致");
      const page = await client.send(new ListObjectsV2Command({ Bucket }));
      assert.ok(!page.IsTruncated);
      const objects = page.Contents ?? [];
      assert.equal(objects.length, byKey.size, "对象键清单不一致");
      assert.deepEqual(objects.map(o => o.Key).sort(), [...byKey.keys()].sort(), "对象键清单不一致");
      for (const [Key, row] of byKey) {
        const object = await client.send(new GetObjectCommand({ Bucket, Key }));
        assert.ok(object.Body);
        const bytes = await object.Body.transformToByteArray();
        assert.equal(bytes.length, Number(row.bytes));
        assert.equal(createHash("sha256").update(bytes).digest("hex"), row.content_sha256);
      }
    }
    await check(source, original.filter(r => r.project_id === sourceProject), new Set([...expected, current]));
    await check(target, received, include ? expected : new Set([localHash]));
    const verifyReturn = () => check(returned, original.filter(r => r.project_id !== sourceProject), include ? expected : new Set());
    if (include) {
      const location = { Bucket: returned.BLOB_S3_BUCKET, Key: "history/unregistered-" + randomUUID() };
      await client.send(new PutObjectCommand({ ...location, Body: Buffer.from("页面说明") }));
      try {
        await assert.rejects(verifyReturn, /对象键清单不一致/);
      } finally {
        await client.send(new DeleteObjectCommand(location));
      }
    }
    await verifyReturn();
    t.diagnostic(include ? `三个独立桶逐键核对数量、长度和摘要。被引用内容 ${expected.size} 份，未引用的新版仅在来源桶。同字节的额外键已检出`
      : "只带引用时接收桶仅保留原有文件，回传桶为空");
  }
  return { source, target, returned, verifyTransfer };
}

test("按实际读取长度限制包体，跨过边界就停止", async () => {
  const { Readable } = await import("node:stream");
  const { readBounded } = await import("./pack.js");
  const stream = () => Readable.from([Buffer.from("甲"), Buffer.from("乙")]);
  assert.equal((await readBounded(stream(), 6)).toString(), "甲乙");
  await assert.rejects(readBounded(stream(), 5), { code: "PACK_TOO_LARGE" });
});

test("项目包在两套数据库和独立存储之间复查原件", { skip: !base && "需要 TEST_DATABASE_URL" }, async t => {
  const admin = postgres(base!, { max:1 });
  const dir = await mkdtemp(join(tmpdir(), "asset-transfer-"));
  const source = "src_"+randomUUID().replaceAll("-",""), target = "dst_"+randomUUID().replaceAll("-","");
  const sourceUrl = new URL("/" + source, base!).href;
  const targetUrl = new URL("/" + target, base!).href;
  await admin`CREATE DATABASE ${admin(source)}`;
  await admin`CREATE DATABASE ${admin(target)}`;
  let closeTarget = async () => {};
  t.after(async () => {
    await closeTarget();
    for (const db of [source,target]) await admin`DROP DATABASE ${admin(db)}`;
    await admin.end();
    await rm(dir, { recursive:true, force:true });
  });
  const stores = await testStores(t, dir, sourceUrl, targetUrl);
  Object.assign(process.env, { AGENT_MODE:"fake", BLOB_DIR:join(dir,"target"), ...stores.target, DEEPSONAR_AUTH_REQUIRED:"true" });
  const sourceDir = join(dir,"source");
  const runSource = (pack?: string, originals = false) => promisify(execFile)(process.execPath,
    ["--import","tsx",fileURLToPath(new URL("./history-source.fixture.ts",import.meta.url))], {
      env: { ...process.env, ...(pack ? stores.returned : stores.source), DATABASE_URL: sourceUrl, HISTORY_SOURCE_DATABASE: source, BLOB_DIR: sourceDir,
        HISTORY_RETURN_PACK: pack, HISTORY_EXPECT_ORIGINALS: originals ? "yes" : "no" },
    });
  await runSource();
  const bytes = await readFile(join(sourceDir,"originals.pack")), refs = await readFile(join(sourceDir,"references.pack"));
  await rm(sourceDir, {recursive:true,force:true});
  process.env.DATABASE_URL = targetUrl;
  const { default: Fastify } = await import("fastify");
  const { sql, migrate } = await import("../db.js");
  const { authHook, generateToken } = await import("../auth.js");
  const { registerRoutes } = await import("../routes.js");
  const { openDeepsonarPack, writeDeepsonarPack, removeFileSafe, transferRoot } = await import("./pack.js");
  const { createSharedAsset, updateSharedAsset } = await import("../domains/shared-assets/index.js");
  const app = Fastify();
  closeTarget = async () => {
    const imports = await sql`SELECT source_artifact_uri FROM data_imports`;
    await Promise.all(imports.map(r => removeFileSafe(String(r.source_artifact_uri))));
    await app.close();
    await sql.end({timeout:5});
  };
  await migrate();
  app.addHook("onRequest",authHook);
  await app.register((await import("@fastify/websocket")).default);
  registerRoutes(app);
  await app.ready();
  const key = generateToken();
  await sql`INSERT INTO api_tokens(name,token_prefix,token_hash,scopes)
    VALUES ('导入员',${key.prefix},${key.hash},ARRAY['admin'])`;
  const headers = {authorization:`Bearer ${key.plaintext}`};
  const importer = generateToken();
  await sql`INSERT INTO api_tokens(name,token_prefix,token_hash,scopes)
    VALUES ('仅导入记录',${importer.prefix},${importer.hash},ARRAY['imports:write'])`;
  const limitedApply = (url:string) => app.inject({method:"POST",url:url+"/apply",payload:{mode:"create_new"},
    headers:{authorization:`Bearer ${importer.plaintext}`}});
  const get = (url:string) => app.inject({method:"GET",url,headers});
  const post = (url:string, payload:object) => app.inject({method:"POST",url,headers,payload});
  async function upload(content:Buffer) {
    const res = await app.inject({method:"POST",url:"/imports",headers:{...headers,"content-type":"application/x-deepsonarpack"},payload:content});
    assert.equal(res.statusCode,201,res.payload);
    return "/imports/"+res.json().id;
  }
  const pack = await openDeepsonarPack(bytes);
  const packRefs = await openDeepsonarPack(refs);
  const [settings] = await sql`SELECT transfer_instance_id FROM global_settings`;
  assert.notEqual(pack.manifest.source.instance_id,settings.transfer_instance_id);
  assert.equal([...packRefs.files.keys()].some(p => p.startsWith("originals/")),false);
  const first = JSON.parse(pack.files.get("data/asset-history.json")!.toString()).messages
    .find((m:{body:string}) => m.body==="web.txt").attachments[0];
  const [local] = await sql`INSERT INTO projects(name) VALUES ('同名项目') RETURNING id`;
  const collision = await createSharedAsset({scope:"project",projectId:local.id,key:"web.txt",bytes:Buffer.from("页面说明"),
    contentType:"text/plain",origin:"human",actor:"本地用户"});
  await updateSharedAsset({ id: String(collision.id), actor: "本地用户", classification: {
    version_id: String(collision.version_id), expected_classification_revision: 1,
    classification_changes: { domains: { add: ["desktop"], remove: [] } },
  } });
  const excluded = /"classification"|"effective_json"|"corrections_json"|"observations_json"|"rule_revision"|"suggestions"|仅供当前目录展示/;
  for (const exported of [pack,packRefs]) {
    assert.doesNotMatch(exported.files.get("data/asset-history.json")!.toString(), excluded);
  }
  for (const [label,content,include] of [["只带引用",refs,false],["携带原件",bytes,true]] as const) {
    await t.test(label+"保留来源，跨项目同名同摘要不关联，重复应用不增加记录",async t => {
      const path = await upload(content);
      const preview = await post(path+"/preview",{});
      assert.equal(preview.statusCode,200,preview.payload);
      assert.deepEqual(preview.json().asset_history,include ? pack.manifest.asset_history : packRefs.manifest.asset_history);
      if (include) {
        const denied = await limitedApply(path);
        assert.equal(denied.statusCode,403,denied.payload);
        assert.equal((await get(path)).json().status,"preview_ready");
      }
      const result = include ? await post(path+"/apply",{mode:"create_new"}) : await limitedApply(path);
      assert.equal(result.statusCode,200,result.payload);
      const project = result.json().project_id;
      const repreview = await post(path+"/preview",{});
      assert.equal(repreview.statusCode,400,repreview.payload);
      assert.equal((await get(path)).json().status,"succeeded");
      if (include) assert.equal((await limitedApply(path)).statusCode,403);
      const again = await post(path+"/apply",{mode:"create_new"});
      assert.equal(again.json().project_id,project,again.payload);
      const [canvas] = await sql`SELECT id FROM canvases WHERE project_id=${project}`;
      await t.test("接收项目不继承待识别计数，同内容的本地文件补算不激活归档", async () => {
        const { backfillAssetClassifications } = await import("../domains/shared-assets/classification-backfill.js");
        await sql`UPDATE shared_asset_version_classifications SET rule_revision=0 WHERE version_id=${String(collision.version_id)}`;
        const check = async () => {
          const page = await get(`/projects/${project}/shared-assets?unclassified=domains`);
          assert.equal(page.statusCode, 200, page.payload);
          assert.deepEqual(page.json().items, []);
          assert.deepEqual(page.json().counts, { exact: 0, suggested: 0, pending: 0, domains: {}, kinds: {}, platforms: {} });
        };
        assert.equal((await get(`/projects/${local.id}/shared-assets`)).json().counts.pending, 1);
        await check();
        assert.equal(await backfillAssetClassifications(new AbortController().signal), 0);
        assert.equal((await get(`/projects/${local.id}/shared-assets`)).json().counts.pending, 0);
        await check();
      });
      const messages = (await get(`/canvases/${canvas.id}/messages`)).json().items;
      assert.equal(messages.length,8);
      const ids = new Set<string>();
      for (const message of messages) {
        const [file] = message.attachments;
        assert.notEqual(message.delivery_status,"planned");
        assert.equal(file.reference_only,!include);
        assert.equal(file.source_instance_id,pack.manifest.source.instance_id);
        assert.equal(file.source_project_id,pack.manifest.source.project_id);
        assert.notEqual(file.version_id,collision.version_id);
        assert.equal(file.version_id===file.source_version_id,!include);
        ids.add(file.version_id);
        const url = `/canvases/${canvas.id}/messages/${message.id}/attachments/${file.version_id}`;
        const preview = await get(url+"/preview"), download = await get(url+"/content");
        if (!include) {
          assert.equal(preview.statusCode,404);
          assert.equal(download.statusCode,404);
          continue;
        }
        assert.equal(preview.statusCode,200,preview.payload);
        assert.equal(download.statusCode,200);
        const expected = pack.files.get(`originals/${file.source_instance_id}/${file.source_project_id}/${file.source_version_id}`);
        assert.deepEqual(download.rawPayload,expected);
        assert.equal(createHash("sha256").update(download.rawPayload).digest("hex"),file.content_sha256);
        const binary = /\.(apk|exe|bin|zip)$/.test(message.body);
        assert.equal(preview.json().previewable,!binary,message.body);
        if (!binary) assert.equal(preview.json().content,expected!.toString("utf8"));
      }
      assert.equal(ids.size,8,"相同字节属于不同的版本");
      const linked = await sql`SELECT id,version FROM task_reports WHERE project_id=${project}
        UNION ALL SELECT id,version FROM finding_reports WHERE project_id=${project}`;
      assert.equal(linked.length,3);
      for (const r of linked) {
        const path = `/reports/${r.id}`;
        assert.match((await get(path+"/markdown")).payload,/归档资料/);
        const citations = (await get(path+"/citations")).json();
        if (r.version===1) {
          assert.deepEqual(citations,{recorded:false,items:[]});
          continue;
        }
        assert.equal(citations.items.length,1);
        const [file] = citations.items;
        assert.ok(ids.has(file.version_id));
        assert.equal(file.source_version_id,first.source_version_id);
        assert.equal(file.content_sha256,first.content_sha256);
        assert.equal(file.reference_only,!include);
        const read = await get(`${path}/citations/${file.version_id}/content`);
        assert.equal(read.statusCode,include ? 200 : 404);
        if (include) assert.equal(read.payload,"页面说明");
        assert.equal((await get(`${path}/citations/${collision.version_id}/content`)).statusCode,404);
      }
      const [{n}] = await sql`SELECT count(*)::int n FROM shared_assets WHERE project_id=${project} AND status='archived'`;
      assert.equal(n,include ? 8 : 0);
      const [{active}] = await sql`SELECT count(*)::int active FROM shared_assets WHERE project_id=${project} AND status='active'`;
      assert.equal(active,0);
      const classifications = await sql`SELECT c.version_id FROM shared_asset_version_classifications c
        JOIN shared_asset_versions v ON v.id=c.version_id JOIN shared_assets a ON a.id=v.asset_id WHERE a.project_id=${project}`;
      assert.equal(classifications.length, 0);
      const [kept] = await sql`SELECT effective_json FROM shared_asset_version_classifications
        WHERE version_id=${String(collision.version_id)}`;
      assert.deepEqual(kept.effective_json.domains, ["desktop"]);

      // 接收方再次导出，包头记录本实例，引用始终使用最初的来源三元组。
      const { runExport } = await import("./export.js");
      const pending = async () => {
        const [row] = await sql`INSERT INTO data_exports(project_id,preset,modules_json,options_json)
          VALUES (${project},'custom','["findings"]',${sql.json({ include_blobs:include })}) RETURNING id`;
        return String(row.id);
      };
      const next = await pending();
      await runExport(next);
      const [row] = await sql`SELECT status,artifact_uri,error FROM data_exports WHERE id=${next}`;
      assert.equal(row.status,"succeeded",String(row.error));
      const reexport = await openDeepsonarPack(await readFile(row.artifact_uri));
      await t.test("回传新项目逐项核对消息、两类报告的版本与摘要，保留来源分类", async () => {
        await runSource(row.artifact_uri, include);
        await stores.verifyTransfer?.(pack.files, include, String(collision.content_sha256), pack.manifest.source.project_id);
      });
      await removeFileSafe(row.artifact_uri);
      assert.equal(reexport.manifest.source.instance_id,settings.transfer_instance_id);
      assert.equal(reexport.manifest.source.project_id,project);
      const history = reexport.files.get("data/asset-history.json")!.toString();
      assert.doesNotMatch(history, excluded);
      const data = JSON.parse(history);
      const [file] = data.messages.find((m:{body:string}) => m.body==="web.txt").attachments;
      assert.deepEqual(file,first);
      assert.equal("classification" in file, false);
      if (!include) {
        const blocked = await post(`/projects/${project}/exports/preview`,
          {preset:"custom",modules:["findings"],include_blobs:true});
        assert.equal(blocked.statusCode,409,blocked.payload);
        return;
      }
      for (const [name, original] of pack.files) {
        if (name.startsWith("originals/")) assert.deepEqual(reexport.files.get(name),original);
      }

      // 读取第一份原件时取消，完成压缩也不能重新发布或留下可下载文件。
      const { getSharedAssetBlobStore } = await import("../blob-store/index.js");
      const store = getSharedAssetBlobStore();
      const read = store.readStream;
      assert.ok(read);
      const id = await pending();
      let cancelled = false;
      store.readStream = async function* (key,signal) {
        if (!cancelled) {
          const result = await post(`/exports/${id}/cancel`,{});
          assert.equal(result.statusCode,200,result.payload);
          cancelled = true;
        }
        yield* read.call(store,key,signal);
      };
      try { await runExport(id); } finally { store.readStream = read; }
      assert.equal(cancelled,true);
      const [after] = await sql`SELECT status,artifact_uri FROM data_exports WHERE id=${id}`;
      assert.equal(after.status,"cancelled");
      assert.equal(after.artifact_uri,null);
      await assert.rejects(access(join(transferRoot(),"exports",id+".deepsonarpack")),{code:"ENOENT"});
    });
  }
  for (const failure of ["ENOSPC", "EEXIST"]) {
    await t.test(`报告写入失败 ${failure} 时回滚项目，只清理本次创建的文件`, async () => {
      const request = await upload(refs);
      assert.equal((await post(request + "/preview", {})).statusCode, 200);
      const before = await sql`SELECT id FROM projects ORDER BY id`;
      const reports = async () => (await fs.readdir(join(dir, "target"), { recursive: true, withFileTypes: true }))
        .filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name)).sort();
      const existing = await reports();
      const targets: string[] = [];
      const originalOpen = fs.open;
      const handles: fs.FileHandle[] = [];
      fs.open = async (path, flags, mode) => {
        if (!String(path).endsWith("/report.md") || targets.push(String(path)) !== 2) {
          return originalOpen(path, flags, mode);
        }
        assert.equal(flags, "wx");
        if (failure === "EEXIST") {
          await fs.writeFile(path, "保留已有文件", { flag: "wx" });
          return originalOpen(path, flags, mode);
        }
        const file = await originalOpen(path, flags, mode);
        handles.push(file);
        file.writeFile = async () => {
          await file.write("部分字节");
          throw Object.assign(new Error("模拟磁盘空间不足"), { code: failure });
        };
        return file;
      };
      syncBuiltinESMExports();
      try {
        const result = await post(request + "/apply", { mode: "create_new" });
        assert.equal(result.statusCode, 400, result.payload);
      } finally {
        fs.open = originalOpen;
        syncBuiltinESMExports();
      }
      if (failure === "ENOSPC") assert.equal(handles[0]?.fd, -1);
      assert.equal(targets.length, 2);
      const state = (await get(request)).json();
      assert.equal(state.status, "failed");
      assert.equal(state.error_code, failure);
      assert.match(state.error, failure === "ENOSPC" ? /存储空间不足/ : /未被覆盖/);
      assert.ok(!state.error.includes(dir));
      assert.deepEqual(await sql`SELECT id FROM projects ORDER BY id`, before);
      if (failure === "EEXIST") {
        assert.equal(await readFile(targets[1]!, "utf8"), "保留已有文件");
        existing.push(targets[1]!);
      }
      assert.deepEqual(await reports(), existing.sort());
    });
  }
  for (const change of ["缺件","改字节","改版本映射","删去引用","篡改声明"]) {
    await t.test(change+"即使重算压缩包校验表也须在创建项目前拒绝",async () => {
      const source = await openDeepsonarPack(bytes);
      const path = [...source.files.keys()].find(p => p.startsWith("originals/"))!;
      const data = JSON.parse(source.files.get("data/asset-history.json")!.toString());
      if (change==="缺件") source.files.delete(path);
      if (change==="改字节") source.files.set(path,Buffer.from("篡改"));
      if (change==="改版本映射") data.originals[0].source_version_id=randomUUID();
      if (change==="删去引用") data.messages[0].attachments=[];
      if (change==="篡改声明") source.manifest.asset_history!.mode="references_only";
      source.files.set("data/asset-history.json",Buffer.from(JSON.stringify(data)));
      const files = [...source.files].filter(([name]) => !["manifest.json","checksums.sha256"].includes(name))
        .map(([path,content]) => ({path,content}));
      const bad = join(dir,"bad.pack");
      await writeDeepsonarPack(files,source.manifest,bad);
      const before = await sql`SELECT id FROM projects ORDER BY id`;
      const id = await upload(await readFile(bad));
      for (const [url,body] of [["/preview",{}],["/apply",{mode:"create_new"}]] as const) {
        const response = await post(id+url,body);
        assert.equal(response.statusCode,400,response.payload);
        assert.match(response.json().error,/原件|引用|清单/);
      }
      assert.deepEqual(await sql`SELECT id FROM projects ORDER BY id`,before);
    });
  }
});
