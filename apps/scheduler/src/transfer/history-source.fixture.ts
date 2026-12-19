import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import Fastify from "fastify";
import { sql, migrate } from "../db.js";
import { finalizeJob } from "../core.js";
import { authHook, generateToken } from "../auth.js";
import { registerRoutes } from "../routes.js";
import { updateSharedAsset } from "../domains/shared-assets/index.js";
import { createHumanMessage } from "../domains/canvas/human-messages.js";
import { removeFileSafe } from "./pack.js";

// 测试进程与目标库物理隔离，只通过导出的数据包传递内容。
const root = process.env.BLOB_DIR!;
assert.ok(process.env.DATABASE_URL?.endsWith("/"+process.env.HISTORY_SOURCE_DATABASE));
const app = Fastify();
const files: string[] = [];
try {
  await migrate();
  app.addHook("onRequest", authHook);
  await app.register((await import("@fastify/websocket")).default);
  registerRoutes(app);
  await app.ready();
  if (process.env.HISTORY_RETURN_PACK) await checkReturnedHistory(process.env.HISTORY_RETURN_PACK);
  else await exportHistory();
} finally {
  await Promise.all(files.map(removeFileSafe));
  await app.close();
  await sql.end({ timeout:5 });
}

// 来源实例保留原始版本记录，文件目录已清空。回传包只能以新项目导入。
async function checkReturnedHistory(path: string) {
  const key = generateToken();
  await sql`INSERT INTO api_tokens(name,token_prefix,token_hash,scopes)
    VALUES ('回传验收',${key.prefix},${key.hash},ARRAY['admin'])`;
  const headers = { authorization: `Bearer ${key.plaintext}` };
  const upload = await app.inject({ method: "POST", url: "/imports", payload: await readFile(path),
    headers: { ...headers, "content-type": "application/x-deepsonarpack" } });
  assert.equal(upload.statusCode, 201, upload.payload);
  const resource = "/imports/" + upload.json().id;
  const preview = await app.inject({ method: "POST", url: resource+"/preview", headers, payload: {} });
  assert.equal(preview.statusCode, 200, preview.payload);
  const applied = await app.inject({ method: "POST", url: resource+"/apply", headers, payload: { mode: "create_new" } });
  assert.equal(applied.statusCode, 200, applied.payload);
  const project = applied.json().project_id;
  const [origin] = await sql`SELECT s.transfer_instance_id,a.project_id,v.id,v.content_sha256,c.effective_json
    FROM shared_assets a JOIN shared_asset_versions v ON v.asset_id=a.id
    JOIN shared_asset_version_classifications c ON c.version_id=v.id CROSS JOIN global_settings s
    WHERE a.logical_key='web.txt' AND v.version=1`;
  assert.notEqual(project, origin.project_id);
  assert.deepEqual(origin.effective_json.domains, ["mobile", "web"]);
  const [canvas] = await sql`SELECT id FROM canvases WHERE project_id=${project}`;
  const messages = `/canvases/${canvas.id}/messages`;
  const result = await app.inject({ method: "GET", url: messages, headers });
  const message = result.json().items.find((m: { body: string }) => m.body === "web.txt");
  const [file] = message.attachments;
  const include = process.env.HISTORY_EXPECT_ORIGINALS === "yes";
  assert.equal(file.reference_only, !include);
  assert.equal(file.source_instance_id, origin.transfer_instance_id);
  assert.equal(file.source_project_id, origin.project_id);
  assert.equal(file.source_version_id, origin.id);
  assert.equal(file.content_sha256, origin.content_sha256);
  assert.equal(file.version, 1);
  assert.equal(file.bytes, Buffer.byteLength("页面说明"));
  assert.equal(file.version_id === origin.id, !include);
  assert.equal("classification" in file, false);
  const response = await app.inject({ method: "GET", headers,
    url: `${messages}/${message.id}/attachments/${file.version_id}/content` });
  assert.equal(response.statusCode, include ? 200 : 404);
  if (include) {
    assert.equal(response.payload, "页面说明");
    assert.equal(createHash("sha256").update(response.rawPayload).digest("hex"), origin.content_sha256);
  }

  // 已回传的两类报告和消息必须引用同一版。只带引用时，即使回到来源实例也不能绑定现存原件。
  const reports = await sql`SELECT id,version,'task' AS kind FROM task_reports WHERE project_id=${project}
    UNION ALL SELECT id,version,'finding' AS kind FROM finding_reports WHERE project_id=${project}`;
  assert.deepEqual(reports.map(r => r.kind + r.version).sort(), ["finding2", "task1", "task2"]);
  for (const report of reports) {
    const url = `/reports/${report.id}/citations`;
    const listed = await app.inject({ method: "GET", headers, url });
    assert.equal(listed.statusCode, 200, listed.payload);
    const citations = listed.json();
    if (report.version === 1) {
      assert.deepEqual(citations, { recorded: false, items: [] });
      continue;
    }
    assert.equal(citations.recorded, true);
    assert.equal(citations.items.length, 1);
    const [citation] = citations.items;
    for (const key of ["version_id", "source_instance_id", "source_project_id", "source_version_id",
      "version", "content_sha256", "bytes", "reference_only"]) {
      assert.equal(citation[key], file[key], report.kind + " " + key);
    }
    const original = await app.inject({ method: "GET", headers, url: `${url}/${citation.version_id}/content` });
    assert.equal(original.statusCode, include ? 200 : 404);
    if (include) assert.deepEqual(original.rawPayload, response.rawPayload);
  }
  const live = await sql`SELECT id FROM shared_assets WHERE project_id=${project} AND status='active'`;
  assert.equal(live.length, 0);
}

async function exportHistory() {
  const project = randomUUID(), canvas = randomUUID(), job = randomUUID(), node = randomUUID();
  await sql`INSERT INTO projects(id,name) VALUES (${project},'来源项目')`;
  // 暂停测试画布的后续调度，让接收作业正常结算后可以导出历史记录。
  await sql`INSERT INTO canvases(id,project_id,title,target_json)
    VALUES (${canvas},${project},'历史资料',${sql.json({network_policy:{allow_egress:false},convergence:{hub_paused:true}})})`;
  await sql`INSERT INTO jobs(id,project_id,canvas_id,type,status,agent_snapshot_json)
    VALUES (${job},${project},${canvas},'audit','running','{}')`;
  await sql`INSERT INTO canvas_nodes(id,canvas_id,node_type,title,job_id) VALUES (${node},${canvas},'job','资料接收',${job})`;
  const token = async (scopes: string[]) => {
    const key = generateToken();
    await sql`INSERT INTO api_tokens(name,project_id,token_prefix,token_hash,scopes)
      VALUES (${randomUUID()},${project},${key.prefix},${key.hash},${scopes})`;
    return { authorization: `Bearer ${key.plaintext}` };
  };
  const scopes = ["exports:read","exports:write","tasks:read","findings:read"];
  const owner = await token([...scopes, "assets:read"]), reader = await token(scopes);
  const uploader = await token(["assets:write"]);
  const sample = async (key: string, bytes: Buffer) => {
    const upload = await app.inject({ method: "POST", url: `/projects/${project}/shared-assets`, payload: bytes,
      headers: { ...uploader, "content-type": "application/octet-stream", "x-asset-key": key,
        "x-asset-content-type": key.endsWith("txt") ? "text/plain" : "application/octet-stream" } });
    assert.equal(upload.statusCode, 201, upload.payload);
    const row = upload.json();
    await createHumanMessage({ id: randomUUID(), canvasId: canvas, target: {kind: "job", node_id: node},
      body: key, attachmentVersionIds: [String(row.version_id)] });
    return row;
  };
  const first = await sample("web.txt", Buffer.from("页面说明"));
  await sample("whitebox.json", Buffer.from('{"name":"资料"}'));
  await sample("blackbox.csv", Buffer.from("编号,名称\n1,样例"));
  await sample("source.ts", Buffer.from("const label = '示例';"));
  for (const key of ["mobile.apk","desktop.exe","firmware.bin","source.zip"]) {
    await sample(key, Buffer.from([0,1,2,3,0xff]));
  }
  await updateSharedAsset({ id: String(first.id), actor: "整理者", classification: {
    version_id: String(first.version_id), expected_classification_revision: 1,
    classification_changes: { domains: { add: ["web", "mobile"], remove: [] } },
  } });
  await updateSharedAsset({ id: String(first.id), expectedVersion: 1, expectedMetadataEtag: String(first.metadata_etag),
    actor: "上传者", content: "目录新版", summary: "仅供当前目录展示" });
  const finished = await sql.begin(tx => finalizeJob(tx as unknown as typeof sql, job, "succeeded", { summary: "资料接收完毕" }));
  assert.equal(finished, true);
  const finding = randomUUID();
  await sql`INSERT INTO findings(id,job_id,project_id,fingerprint,title,severity,verify_status)
    VALUES (${finding},${job},${project},'fixture','已归档单项','low','confirmed')`;
  const markdown = "## 归档资料\n\n文件校验信息 "+first.content_sha256;
  const digest = createHash("sha256").update(markdown).digest("hex");
  for (const kind of ["task","finding","historical"]) {
    const id = randomUUID(), uri = id+".md";
    await mkdir(root, {recursive:true});
    await writeFile(join(root,uri),markdown);
    const row = { id, canvas_id: canvas, project_id: project, version: kind === "historical" ? 1 : 2,
      status: "succeeded", input_uri: "input", input_sha256: digest, markdown_uri: uri, markdown_sha256: digest,
      summary_json: { asset_citations_recorded: kind !== "historical" } as never };
    if (kind === "finding") await sql`INSERT INTO finding_reports ${sql({ ...row, finding_id: finding })}`;
    else await sql`INSERT INTO task_reports ${sql(row)}`;
    if (kind !== "historical") {
      await sql`INSERT INTO report_asset_citations(task_report_id,finding_report_id,section,version_id,scope_type,version,filename,content_sha256,bytes,position)
        VALUES (${kind==="task" ? id : null},${kind==="finding" ? id : null},'technical_context',${first.version_id as string},
          'project',1,'web.txt',${first.content_sha256 as string},${Buffer.byteLength("页面说明")},0)`;
    }
  }
  const url = `/projects/${project}/exports`;
  for (const include of [false,true]) {
    const payload = { preset: "custom", modules:["findings"], include_blobs: include };
    const headers = include ? owner : reader;
    if (include) {
      const denied = await app.inject({ method: "POST", url, headers: reader, payload });
      assert.equal(denied.statusCode, 403, denied.payload);
    }
    const preview = await app.inject({ method:"POST", url:url+"/preview", headers, payload });
    assert.equal(preview.statusCode,200,preview.payload);
    const details = preview.json().asset_history;
    assert.deepEqual([details.messages, details.reports, details.unrecorded_reports, details.references, details.originals],
      [8,3,1,10,include ? 8 : 0]);
    const create = await app.inject({ method:"POST", url, headers, payload });
    assert.equal(create.statusCode,201,create.payload);
    const id = create.json().id;
    for (let i=0; i<400; i++) {
      const [row] = await sql`SELECT status,error,artifact_uri FROM data_exports WHERE id=${id}`;
      if (row.status === "failed") assert.fail(String(row.error));
      if (row.status === "succeeded") { files.push(String(row.artifact_uri)); break; }
      await delay(25);
    }
    const download = (h = headers) => app.inject({ method:"GET", url:`/exports/${id}/download`, headers:h });
    const list = await app.inject({ method: "GET", url, headers });
    const current = list.json().find((x:{ id:string }) => x.id === id);
    assert.deepEqual(current.asset_history, details);
    assert.ok(current.download_allowed);
    const info = await app.inject({ method:"GET", url:`/exports/${id}`, headers: reader });
    assert.equal(info.json().download_allowed,!include);
    assert.equal(info.json().options_json,undefined);
    assert.equal(info.json().artifact_uri,undefined);
    assert.deepEqual(info.json().asset_history,include ? null : details);
    const result = await download();
    assert.equal(result.statusCode,200,result.statusCode === 200 ? "" : result.payload);
    assert.ok(String(result.headers["content-disposition"]).includes(`-${include ? "originals" : "references"}-${id.slice(0,8)}`));
    await writeFile(join(root,include ? "originals.pack" : "references.pack"),result.rawPayload);
    if (include) {
      assert.equal((await download(reader)).statusCode,403);
      await sql`UPDATE shared_assets SET status='quarantined' WHERE id=${first.id as string}`;
      assert.equal((await download()).statusCode,409);
      assert.equal((await app.inject({ method:"POST",url:url+"/preview",headers,payload })).statusCode,409);
      // 结束拒绝下载的独立测试场景，后续在可读的来源项目核对回传包。
      await sql`UPDATE shared_assets SET status='active' WHERE id=${first.id as string}`;
    }
  }
}
