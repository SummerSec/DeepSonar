import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { bootstrapOfficialSkillCatalog } from "./domains/skill-source/official-catalog-publication.js";
import { OfficialCatalogError, readBundledOfficialCatalog } from "./domains/skill-source/official-catalog-release.js";
import { DEEPSONAR_SKILLS_SOURCE_ID, moduleDigest, parseOfficialCatalog, OFFICIAL_SKILL_SOURCE_ID as sourceId } from "./domains/skill-source/official-catalog.js";
import { createKnowledgeRuntime } from "./domains/project-knowledge/runtime.js";
import { withKnowledgeDatabase, type TestSql } from "./domains/project-knowledge/test-support.js";
import { encodeSkillSourceManifest, freezeJobSkillCatalog, loadJobSkillCatalog } from "./job-skill-catalog.js";
import { getSharedAssetBlobStore, setSharedAssetBlobStoreForTests, sharedAssetBlobUri, type BlobStore } from "./blob-store/index.js";
import { createJobInTransaction } from "./core.js";
import { refreshTrustedSkillSourcesOnce, type SkillSourceRateLimitWindow, type SkillSourceRefreshTarget } from "./skill-source-refresh.js";
import { rebuildSchemaOnReservedSession } from "./schema-rebuild.js";
import { SCHEMA_VERSION } from "./schema-version.js";
import type { MigrationConnection } from "./migration-runner.js";
import { contentHashOf, startSkillSourceBootSync, syncSkillSource, syncTrustedSkillSourcesOnce } from "./skill-sources.js";

const options = { skip: !process.env.TEST_DATABASE_URL, timeout: 30_000 };
const commit = "a".repeat(40);
const tag = "v1.2.3";
const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const selector = `${sourceId}:skills/deepsonar-report-summary`;

async function fixtureCatalog(version: number, removed = false): Promise<string> {
  const catalog = await readBundledOfficialCatalog();
  catalog.version = version;
  const module = catalog.modules.find(m => m.id === "skills/deepsonar-report-summary")!;
  if (removed) {
    module.id = "skills/new-summary";
    module.name = "new-summary";
  }
  module.files["SKILL.md"] = `---\nname: ${module.name}\ndescription: 汇总现有证据。\n---\n版本 ${version}\n`;
  module.sha256 = moduleDigest(module);
  catalog.modules.sort((a, b) => a.id.localeCompare(b.id));
  catalog.content_hash = sha(JSON.stringify([catalog.schema, catalog.publisher, catalog.channel, version,
    catalog.modules.map(m => [m.id, m.kind, m.plugin, m.name, m.description, m.sha256])]));
  return JSON.stringify(catalog);
}

function releaseFetch(bytes: string, error?: "digest" | "publisher" | "workflow" | "signature" | "download" | "format") : typeof fetch {
  return async (input, init) => {
    assert.equal(init?.redirect, "error");
    const url = new URL(String(input));
    if (url.hostname === "raw.githubusercontent.com") {
      assert.equal(url.pathname, `/SummerSec/DeepSonar/${commit}/agent-harness/official-skill-catalog.json`);
      if (error === "download") throw new Error("网络断开");
      return new Response(error === "format" ? "{}" : bytes);
    }
    assert.equal(url.origin, "https://api.github.com");
    const path = url.pathname.replace(/^\/repos\/SummerSec\/DeepSonar/, "");
    switch (path) {
      case "/releases/latest": return Response.json({ tag_name: tag, draft: false, prerelease: false,
        author: { id: error === "publisher" ? 1 : 41898282, login: "github-actions[bot]" },
        assets: [{ name: "official-skill-catalog.json", state: "uploaded", digest: `sha256:${sha(error === "format" ? "{}" : bytes + (error === "digest" ? "!" : ""))}` }] });
      case `/commits/refs%2Ftags%2F${tag}`: return Response.json({ sha: commit });
      case "/actions/workflows/325183280/runs": return Response.json({ workflow_runs: [{ id: 12, run_attempt: 1,
        workflow_id: 325183280, path: ".github/workflows/release.yml", event: "push", head_branch: error === "workflow" ? "main" : tag,
        head_sha: commit, status: "completed", conclusion: "failure", repository: { id: 1242501120 }, head_repository: { id: 1242501120 } }] });
      case "/actions/runs/12/attempts/1/jobs": return Response.json({ jobs: [
        { name: "prepare-release", head_sha: commit, conclusion: "success",
          steps: [{ name: "Freeze exact validated release payload", conclusion: "success" }] },
        { name: "platform-signatures", head_sha: commit, conclusion: error === "signature" ? "failure" : "success",
          steps: [{ name: "Sign frozen GHCR indexes and verify positive and tampered metadata", conclusion: "success" }] },
      ] });
      default: throw new Error(`意外地址 ${path}`);
    }
  };
}

async function isolated(run: (f: Awaited<ReturnType<typeof setup>>) => Promise<void>, baseline?: string) {
  const dir = await mkdtemp(join(tmpdir(), "official-skill-"));
  const bytes = new Map<string, Buffer>();
  const store: BlobStore = { kind: "fs", put: async (key, value) => { bytes.set(key, Buffer.from(value)); },
    get: async key => { const value = bytes.get(key); assert.ok(value); return Buffer.from(value); },
    exists: async key => bytes.has(key), materializeLocal: async () => { throw new Error("意外调用"); } };
  setSharedAssetBlobStoreForTests(store);
  try { await withKnowledgeDatabase(async db => run(await setup(db, dir, () => [...bytes.keys()].sort())), baseline); }
  finally { setSharedAssetBlobStoreForTests(null); await rm(dir, { recursive: true, force: true }); }
}

async function setup(db: Parameters<Parameters<typeof withKnowledgeDatabase>[0]>[0], dir: string, blobKeys: () => string[]) {
  const projectId = randomUUID(), canvasId = randomUUID();
  const [{ name }] = await db`SELECT current_database() AS name`;
  const url = new URL(process.env.TEST_DATABASE_URL!);
  url.pathname = `/${name}`;
  await db`INSERT INTO projects (id, name) VALUES (${projectId}, '官方目录验收')`;
  await db`INSERT INTO canvases (id, project_id, title, target_json) VALUES (${canvasId}, ${projectId}, '合成任务', '{"network_policy":{"allow_egress":false}}')`;
  const source = async () => (await db`SELECT * FROM skill_sources WHERE id=${sourceId}`)[0]!;
  const sync = (get: typeof fetch, signal?: AbortSignal, actor = "boot") =>
    syncSkillSource(sourceId, actor, signal, { db, databaseUrl: url.toString(), fetchOfficial: get });
  const freeze = () => freezeJobSkillCatalog(db as never, projectId);
  const audits = () => db`SELECT after_json FROM audit_logs WHERE action='skill_source.official_published' AND resource_id=${sourceId} ORDER BY id`;
  return { db, dir, projectId, canvasId, url, source, sync, freeze, audits, blobKeys };
}

test("断网空库首条普通 Job 从随包清单发现并读取 Skill", options, async () => {
  const fetchBefore = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error("测试禁止访问网络"); };
  try {
    await isolated(async f => {
      await bootstrapOfficialSkillCatalog(f.db);
      const { created: job } = await f.db.begin(tx => createJobInTransaction(tx as never,
        { projectId: f.projectId, canvasId: f.canvasId, type: "explore" }));
      assert.ok(job);
        const jobId = String(job.id);
        await f.db`UPDATE jobs SET status='running',lease_expires_at=now()+interval '1 hour',started_at=now() WHERE id=${jobId}`;
        await f.db`INSERT INTO job_attempts(job_id,attempt_no,phase,session_id) VALUES(${jobId},1,'agent.ready',${jobId})`;
        const runtime = createKnowledgeRuntime({ db: f.db as never, governanceHash: "0".repeat(64) });
        const context = { jobId, projectId: f.projectId, canvasId: f.canvasId, eventId: randomUUID(), tokenId: randomUUID(), idempotencyKey: null };
        const list = await runtime({ ...context, operationId: "list_available_skills", input: {} });
        assert.ok(Array.isArray(list?.skills));
        const skills = list.skills as Array<{ selector: string; content_hash: string }>;
        const skill = skills.find(item => item.selector === selector);
        assert.ok(skill, "官方目录应包含 deepsonar-report-summary");
        assert.ok(skills.some(item => item.selector === `${sourceId}:skills/deepsonar-hub-orchestration`), "官方目录应包含 deepsonar-hub-orchestration");
        const pull = await runtime({ ...context, operationId: "pull_skill", input: { selector, expected_content_hash: skill.content_hash } });
        const file = join(f.dir, "SKILL.md");
        assert.ok(pull?.skill);
        await writeFile(file, (pull.skill as { files: Record<string, string> }).files["SKILL.md"]!);
        const bundledSummary = (await readBundledOfficialCatalog()).modules.find(m => m.id === "skills/deepsonar-report-summary")!;
        assert.equal(await readFile(file, "utf8"), bundledSummary.files["SKILL.md"]);
        await bootstrapOfficialSkillCatalog(f.db);
        assert.equal((await f.audits()).length, 1);
    });
  } finally { globalThis.fetch = fetchBefore; }
});

test("启动与周期入口自动发布，旧 Job 与角色选择保持原样", options, async () => {
  await isolated(async f => {
    const baseVersion = (await readBundledOfficialCatalog()).version;
    await bootstrapOfficialSkillCatalog(f.db);
    const oldJob = await f.freeze();
    await f.db`UPDATE role_configs SET modules_json=${f.db.json([selector])} WHERE project_id IS NULL`;
    const listSources = async () => [await f.source() as { id: string; name: string; repo_url: string; branch: string; last_commit_sha: string | null }];
    const b = releaseFetch(await fixtureCatalog(baseVersion + 1, true));
    await syncTrustedSkillSourcesOnce({ listSources, timeoutMs: 5_000, sync: (_id, signal) => f.sync(b, signal) });
    const newJob = await f.freeze();
    assert.notEqual(newJob.catalog_hash, oldJob.catalog_hash);
    assert.ok((await loadJobSkillCatalog(f.db as never, f.projectId, oldJob))[0]?.catalog.some(m => m.name === "deepsonar-report-summary"));
    assert.ok((await loadJobSkillCatalog(f.db as never, f.projectId, newJob))[0]?.catalog.some(m => m.name === "new-summary"));
    assert.deepEqual((await f.db`SELECT modules_json FROM role_configs WHERE project_id IS NULL LIMIT 1`)[0]?.modules_json, [selector]);
    const run = (get: typeof fetch) => refreshTrustedSkillSourcesOnce({ listSources, timeoutMs: 5_000, maxAttempts: 1,
      sync: (_id, actor, signal) => f.sync(get, signal, actor) });
    assert.equal((await run(b))[0]?.status, "unchanged");
    assert.equal((await run(releaseFetch(await fixtureCatalog(baseVersion + 2))))[0]?.status, "updated");
    await bootstrapOfficialSkillCatalog(f.db);
    assert.equal(Number((await f.source()).official_catalog_version), baseVersion + 2);
    assert.deepEqual((await f.audits()).map(r => r.after_json.version), [baseVersion, baseVersion + 1, baseVersion + 2]);
    assert.equal((await f.source()).candidate_hash, null);
  });
});

function historicalFile(ref: string, path: string): string {
  return execFileSync("git", ["show", `${ref}:${path}`], { encoding: "utf8", maxBuffer: 4 * 1024 * 1024 });
}

// 旧库只预置当时的清单和发布指针，不在重建前执行当前基线的发布事务。
async function seedHistoricalCatalog(db: TestSql, bytes: string) {
  const parsed = parseOfficialCatalog(JSON.parse(bytes));
  assert.ok(parsed.ok);
  assert.equal(parsed.catalog.version, 4);
  const catalog = parsed.catalog.modules.map(({ id, kind, plugin, name, description, files }) => ({
    id, kind, plugin, name, description,
    files: Object.fromEntries(Object.entries(files).sort(([a], [b]) => a.localeCompare(b))),
  }));
  const manifest = encodeSkillSourceManifest({ sourceId, commitSha: null, catalog });
  const hash = createHash("sha256").update(manifest).digest("hex");
  const uri = sharedAssetBlobUri(hash);
  await getSharedAssetBlobStore().put(uri, manifest, { contentType: "application/json" });
  await db`INSERT INTO shared_asset_blobs(content_sha256, bytes, content_type, blob_uri)
    VALUES (${hash}, ${manifest.length}, 'application/json', ${uri})`;
  await db`UPDATE skill_sources SET official_catalog_version = ${parsed.catalog.version},
    catalog_json = ${db.json(catalog)}, catalog_snapshot_hash = ${hash}, last_content_hash = ${contentHashOf(catalog)},
    last_commit_sha = NULL, synced_at = now(), synced_by = 'fixture', last_checked_at = now()
    WHERE id = ${sourceId}`;
  return hash;
}

test("#1720/#1721 两种已发布版本 4 目录从 schema 93 重建后升级，历史快照保持可读", { ...options, timeout: 90_000 }, async () => {
  const baseline = historicalFile("refs/tags/v0.8.11", "database/schema.sql");
  const bundled = await readBundledOfficialCatalog();
  assert.ok(bundled.version > 4);
  const versions = ["v0.8.9", "v0.8.11"].map(tag => historicalFile(`refs/tags/${tag}`, "agent-harness/official-skill-catalog.json"));
  const upgraded = new Set<string>();
  for (const [i, bytes] of versions.entries()) {
    await isolated(async f => {
      const hash = await seedHistoricalCatalog(f.db, bytes);
      const before = await f.source();
      assert.equal(before.catalog_snapshot_hash, hash);
      assert.equal(Number(before.official_catalog_version), 4);
      const frozen = await f.freeze();
      const history = await loadJobSkillCatalog(f.db as never, f.projectId, frozen);
      assert.ok(history.find(source => source.id === sourceId)?.catalog.length);
      await f.db`UPDATE skill_sources SET last_sync_error = 'official_version_conflict' WHERE id = ${sourceId}`;
      const result = await rebuildSchemaOnReservedSession(
        // SAFETY: 隔离数据库的专用连接实现重建所需的查询和 release。
        () => f.db.reserve() as unknown as Promise<MigrationConnection & { release: () => void }>,
        { mode: "apply", dump: false, terminateScheduler: false });
      assert.equal(result.plan.currentVersion, 93);
      assert.equal(result.plan.targetVersion, SCHEMA_VERSION);
      assert.equal(result.applied, true);
      assert.equal((await f.source()).last_sync_error, "official_version_conflict");
      assert.equal((await f.source()).catalog_snapshot_hash, hash);
      await f.db`UPDATE skill_sources SET last_sync_error = NULL WHERE id = ${sourceId}`;
      const blobsBefore = f.blobKeys();
      const blobRowsBefore = (await f.db`SELECT content_sha256 FROM shared_asset_blobs ORDER BY content_sha256`).map(r => String(r.content_sha256));
      const auditsBefore = (await f.audits()).length;
      await assert.rejects(f.sync(releaseFetch(versions[1 - i]!)), /official_version_conflict/);
      assert.equal((await f.source()).catalog_snapshot_hash, before.catalog_snapshot_hash);
      assert.equal((await f.source()).last_sync_error, "official_version_conflict");
      assert.equal((await f.source()).candidate_hash, null);
      assert.equal((await f.audits()).length, auditsBefore);
      assert.deepEqual(f.blobKeys(), blobsBefore, "同版冲突不得写入孤立 CAS blob");
      assert.deepEqual(
        (await f.db`SELECT content_sha256 FROM shared_asset_blobs ORDER BY content_sha256`).map(r => String(r.content_sha256)),
        blobRowsBefore,
        "同版冲突不得写入孤立 shared_asset_blobs 索引行",
      );
      await bootstrapOfficialSkillCatalog(f.db);
      const live = await f.source();
      assert.equal(Number(live.official_catalog_version), bundled.version);
      assert.equal(live.last_sync_error, null);
      assert.ok(live.catalog_snapshot_hash);
      upgraded.add(live.catalog_snapshot_hash);
      assert.deepEqual(await loadJobSkillCatalog(f.db as never, f.projectId, frozen), history);
      await assert.rejects(f.sync(async () => new Response(null, { status: 429 })), /official_rate_limited/);
      assert.equal((await f.source()).last_sync_error, "official_rate_limited");
      assert.equal((await f.source()).catalog_snapshot_hash, live.catalog_snapshot_hash);
    }, baseline);
  }
  assert.equal(upgraded.size, 1);
});

test("#1721 主线 schema 94（#1689）重建至当前基线退役旧交付自动化表并允许记录限流与超限错误码", { ...options, timeout: 90_000 }, async () => {
  const baselineV94 = historicalFile("0c78cafcd", "database/schema.sql");
  await isolated(async f => {
    const hash = await seedHistoricalCatalog(f.db, historicalFile("0c78cafcd", "agent-harness/official-skill-catalog.json"));
    const liveBefore = await f.source();
    assert.equal(liveBefore.catalog_snapshot_hash, hash);
    await f.db`
      INSERT INTO project_automation_rules (project_id, name, trigger_kind, event_type, template_json)
      VALUES (${f.projectId}, 'v94-交付自动化旧规则', 'event', 'project_task.converged', '{}'::jsonb)
    `;
    // 旧主线 v94 约束尚未包含 official_rate_limited，落库会被 CHECK 拒绝。
    await assert.rejects(
      f.db`UPDATE skill_sources SET last_sync_error = 'official_rate_limited' WHERE id = ${sourceId}`,
      /skill_sources_last_sync_error_check/,
    );

    const result = await rebuildSchemaOnReservedSession(
      // SAFETY: 隔离数据库的专用连接实现重建所需的查询和 release。
      () => f.db.reserve() as unknown as Promise<MigrationConnection & { release: () => void }>,
      { mode: "apply", dump: false, terminateScheduler: false });
    assert.equal(result.plan.currentVersion, 94);
    assert.equal(result.plan.targetVersion, SCHEMA_VERSION);
    assert.equal(result.applied, true);

    assert.deepEqual(result.plan.droppedTables, [
      "project_automation_events",
      "project_automation_receipts",
      "project_automation_rules",
    ]);
    const [retired] = await f.db`SELECT to_regclass('public.project_automation_rules')::text AS rel`;
    assert.equal(retired?.rel, null);

    await assert.rejects(f.sync(async () => new Response(null, { status: 429 })),
      error => error instanceof OfficialCatalogError && error.code === "official_rate_limited");
    assert.equal((await f.source()).last_sync_error, "official_rate_limited");
    assert.equal((await f.source()).catalog_snapshot_hash, liveBefore.catalog_snapshot_hash);

    await assert.rejects(f.sync(async () => new Response(new Uint8Array(2 * 1024 * 1024 + 1))),
      error => error instanceof OfficialCatalogError && error.code === "official_response_too_large");
    assert.equal((await f.source()).last_sync_error, "official_response_too_large");
    assert.equal((await f.source()).catalog_snapshot_hash, liveBefore.catalog_snapshot_hash);
  }, baselineV94);
});

test("#1721 限流写库后保留异常和重置时间，启动和周期检查共享等待窗口，超大响应保留目录", options, async () => {
  await isolated(async f => {
    await bootstrapOfficialSkillCatalog(f.db);
    const initial = await f.source();
    const listSources = async () => [initial as SkillSourceRefreshTarget];
    for (const status of [403, 429]) {
      let calls = 0;
      const reset = Math.ceil(Date.now() / 1000) + 3600;
      const next = new Date(reset * 1000).toISOString();
      const windows = new Map<string, SkillSourceRateLimitWindow>();
      const sync = async (_id: string, signal: AbortSignal) => f.sync(async () => {
        calls++;
        return new Response(null, { status, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(reset) } });
      }, signal);
      let slept!: (ms: number) => void;
      const delay = new Promise<number>(resolve => { slept = resolve; });
      const stop = startSkillSourceBootSync({ enabled: true, listSources, rateLimitWindows: windows, sync,
        sleep: async ms => { slept(ms); stop(); } });
      try {
        assert.ok((await delay) > 3_500_000);
        assert.equal((await f.source()).last_sync_error, "official_rate_limited");
        const [skipped] = await refreshTrustedSkillSourcesOnce({ listSources, rateLimitWindows: windows,
          sync: (id, _actor, signal) => sync(id, signal) });
        assert.equal(skipped?.skipped_rate_limit, true);
        assert.equal(skipped?.next_check_at, next);
        assert.equal(calls, 1);
      } finally { stop(); }
    }
    await assert.rejects(f.sync(async () => new Response(new Uint8Array(2 * 1024 * 1024 + 1))),
      error => error instanceof OfficialCatalogError && error.code === "official_response_too_large");
    const live = await f.source();
    assert.equal(live.last_sync_error, "official_response_too_large");
    assert.equal(live.catalog_snapshot_hash, initial.catalog_snapshot_hash);
    assert.equal((await f.audits()).length, 1);
  });
});

test("#2160 发布事务失败或原件正在回收时保留真实原因和上一版指针", options, async () => {
  await isolated(async f => {
    await bootstrapOfficialSkillCatalog(f.db);
    const before = await f.source();
    const next = await fixtureCatalog(Number(before.official_catalog_version) + 1);
    await f.db.unsafe(`
      CREATE FUNCTION reject_catalog_publication() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'publication_failed' USING ERRCODE = '40001'; END $$;
      CREATE TRIGGER reject_catalog_publication BEFORE UPDATE OF catalog_snapshot_hash ON skill_sources
        FOR EACH ROW EXECUTE FUNCTION reject_catalog_publication()`);
    await assert.rejects(f.sync(releaseFetch(next)), error =>
      error instanceof Error && "code" in error && error.code === "40001");
    assert.equal((await f.source()).last_sync_error, null);
    await f.db.unsafe("DROP TRIGGER reject_catalog_publication ON skill_sources; DROP FUNCTION reject_catalog_publication()");
    const hash = await seedHistoricalCatalog(f.db, historicalFile("refs/tags/v0.8.11", "agent-harness/official-skill-catalog.json"));
    await f.db`UPDATE shared_asset_blobs SET gc_pending=true WHERE content_sha256=${hash}`;
    await assert.rejects(f.sync(releaseFetch(historicalFile("refs/tags/v0.8.11", "agent-harness/official-skill-catalog.json"))), /asset_blob_gc_pending/);
    const after = await f.source();
    assert.equal(after.catalog_snapshot_hash, hash);
    assert.equal(after.last_sync_error, null);
  });
});

test("下载、来源、格式、摘要和超时失败保留上一版", options, async () => {
  await isolated(async f => {
    const baseVersion = (await readBundledOfficialCatalog()).version;
    await bootstrapOfficialSkillCatalog(f.db);
    const initial = await f.source();
    const bytes = await fixtureCatalog(baseVersion + 1);
    for (const [reason, error] of [["official_download_failed", "download"], ["official_release_unverified", "publisher"],
      ["official_release_unverified", "workflow"], ["official_release_unverified", "signature"], ["official_format_invalid", "format"], ["official_digest_invalid", "digest"]] as const) {
      await assert.rejects(f.sync(releaseFetch(bytes, error)), new RegExp(reason));
      assert.equal((await f.source()).last_sync_error, reason);
    }
    const cancelled = new AbortController();
    await assert.rejects(f.sync(async () => { cancelled.abort(); throw Error("检查超时"); }, cancelled.signal), /official_check_timeout/);
    assert.equal((await f.source()).last_sync_error, "official_check_timeout");
    const live = await f.source();
    assert.equal(live.catalog_snapshot_hash, initial.catalog_snapshot_hash);
    assert.equal(live.candidate_hash, null);
    assert.equal((await f.audits()).length, 1);
  });
});

test("迟到同步不会覆盖平台撤销，项目停用与同名源保持隔离", options, async () => {
  await isolated(async f => {
    const baseVersion = (await readBundledOfficialCatalog()).version;
    await bootstrapOfficialSkillCatalog(f.db);
    await f.db`INSERT INTO project_skill_sources(project_id,skill_source_id,enabled) VALUES(${f.projectId},${sourceId},false)`;
    const b = releaseFetch(await fixtureCatalog(baseVersion + 1));
    const check: typeof fetch = async (url, init) => {
      if (String(url).startsWith("https://raw.githubusercontent.com/")) {
        await f.db`UPDATE skill_sources SET enabled=false,trust_status='disabled' WHERE id=${sourceId}`;
      }
      return b(url, init);
    };
    await assert.rejects(f.sync(check), /SKILL_SOURCE_CANDIDATE_CONFLICT/);
    await bootstrapOfficialSkillCatalog(f.db);
    assert.equal((await f.source()).trust_status, "disabled");
    assert.equal(Number((await f.source()).official_catalog_version), baseVersion);
    assert.equal((await f.freeze()).sources.some(s => s.source_id === sourceId), false);
    await f.db`UPDATE skill_sources SET enabled=true,trust_status='trusted',name='官方源' WHERE id=${sourceId}`;
    await f.sync(b);
    assert.equal((await f.freeze()).sources.some(s => s.source_id === sourceId), false, "项目停用在更新后仍生效");
    const thirdParty = randomUUID();
    await f.db`INSERT INTO skill_sources(id,name,repo_url,branch) VALUES(${thirdParty},'DeepSonar-Builtin','https://127.0.0.1/SummerSec/DeepSonar.git','main')`;
    const result = await syncSkillSource(thirdParty, "fixture", undefined, { db: f.db, databaseUrl: f.url.toString(),
      fetchOfficial: () => assert.fail("第三方不能触发官方发行检查"),
      execFile: async (_file, args) => {
        if (args[0] === "clone") {
          const dir = join(args.at(-1)!, "summary");
          await mkdir(dir);
          await writeFile(join(dir, "SKILL.md"), "---\nname: summary\n---\n合成文件");
          return { stdout: "" };
        }
        return { stdout: commit };
      } });
    assert.match(result.candidate_hash!, /^[a-f0-9]{64}$/);
    const [row] = await f.db`SELECT trust_status,catalog_snapshot_hash,official_catalog_version FROM skill_sources WHERE id=${thirdParty}`;
    assert.deepEqual({ ...row }, { trust_status: "quarantined", catalog_snapshot_hash: null, official_catalog_version: null });
  });
});

test("#1569 DeepSonar-Skills 默认 auto_update=on 自动发布仓库全部与新增模块，关闭后退回候选审批", options, async () => {
  await isolated(async f => {
    const commit1 = "b".repeat(40);
    const commit2 = "c".repeat(40);
    const syncSkills = (rev: string, extraSkill?: string) => syncSkillSource(
      DEEPSONAR_SKILLS_SOURCE_ID,
      "scheduled",
      undefined,
      {
        db: f.db,
        databaseUrl: f.url.toString(),
        skipIfUnchanged: false,
        execFile: async (_file, args) => {
          if (args[0] === "clone") {
            const root = args.at(-1)!;
            await mkdir(join(root, "web-blackbox", "rce"), { recursive: true });
            await writeFile(join(root, "web-blackbox", "rce", "SKILL.md"), "---\nname: bb-rce\ndescription: RCE audit\n---\nbody");
            if (extraSkill) {
              await mkdir(join(root, extraSkill), { recursive: true });
              await writeFile(join(root, extraSkill, "SKILL.md"), `---\nname: ${extraSkill}\ndescription: new skill\n---\nbody`);
            }
            return { stdout: "" };
          }
          return { stdout: rev };
        },
      },
    );

    const r1 = await syncSkills(commit1);
    assert.equal(r1.auto_published, true);
    assert.equal(r1.candidate_hash, null);
    assert.equal(r1.modules, 1);

    // 上游新增 Skill 时自动纳入并发布，所有未停用项目立即可见
    const r2 = await syncSkills(commit2, "mobile-audit");
    assert.equal(r2.auto_published, true);
    assert.equal(r2.candidate_hash, null);
    assert.equal(r2.modules, 2);
    const frozen = await f.freeze();
    const skillsEntry = frozen.sources.find(s => s.source_id === DEEPSONAR_SKILLS_SOURCE_ID);
    assert.equal(skillsEntry?.module_count, 2);

    // 关闭 auto_update 后，新提交仅生成待审批候选，不改 live 目录
    await f.db`UPDATE skill_sources SET auto_update='off' WHERE id=${DEEPSONAR_SKILLS_SOURCE_ID}`;
    const r3 = await syncSkills("d".repeat(40), "extra-pending");
    assert.equal(r3.auto_published, false);
    assert.match(r3.candidate_hash!, /^[a-f0-9]{64}$/);
  });
});
