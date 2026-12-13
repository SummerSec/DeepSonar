import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { bootstrapOfficialSkillCatalog } from "./domains/skill-source/official-catalog-publication.js";
import { readBundledOfficialCatalog } from "./domains/skill-source/official-catalog-release.js";
import { DEEPSONAR_SKILLS_SOURCE_ID, moduleDigest, OFFICIAL_SKILL_SOURCE_ID as sourceId } from "./domains/skill-source/official-catalog.js";
import { createKnowledgeRuntime } from "./domains/project-knowledge/runtime.js";
import { withKnowledgeDatabase } from "./domains/project-knowledge/test-support.js";
import { freezeJobSkillCatalog, loadJobSkillCatalog } from "./job-skill-catalog.js";
import { setSharedAssetBlobStoreForTests, type BlobStore } from "./blob-store/index.js";
import { createJobInTransaction } from "./core.js";
import { refreshTrustedSkillSourcesOnce } from "./skill-source-refresh.js";
import { syncSkillSource, syncTrustedSkillSourcesOnce } from "./skill-sources.js";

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

async function isolated(run: (f: Awaited<ReturnType<typeof setup>>) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "official-skill-"));
  const bytes = new Map<string, Buffer>();
  const store: BlobStore = { kind: "fs", put: async (key, value) => { bytes.set(key, Buffer.from(value)); },
    get: async key => { const value = bytes.get(key); assert.ok(value); return Buffer.from(value); },
    exists: async key => bytes.has(key), materializeLocal: async () => { throw new Error("意外调用"); } };
  setSharedAssetBlobStoreForTests(store);
  try { await withKnowledgeDatabase(async db => run(await setup(db, dir))); }
  finally { setSharedAssetBlobStoreForTests(null); await rm(dir, { recursive: true, force: true }); }
}

async function setup(db: Parameters<Parameters<typeof withKnowledgeDatabase>[0]>[0], dir: string) {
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
  return { db, dir, projectId, canvasId, url, source, sync, freeze, audits };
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
