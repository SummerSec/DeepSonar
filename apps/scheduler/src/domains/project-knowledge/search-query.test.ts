import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import {
  buildBoundedKnowledgeCatalogEntries,
  extractBoundedKnowledgeSummary,
  freezeProjectKnowledgeCatalog,
  KNOWLEDGE_CATALOG_SUMMARY_MAX_BYTES,
  KNOWLEDGE_CATALOG_SUMMARY_MAX_CHARS,
  truncateBoundedKnowledgeSummary,
  type KnowledgeCatalogEntry,
} from "./catalog-snapshot.js";
import { setSharedAssetBlobStoreForTests, sharedAssetBlobUri, type BlobStore } from "../../blob-store/index.js";
import {
  createProjectKnowledgeApplication,
  filterAndRankKnowledgeCatalogEntries,
  type KnowledgeSearchCatalogEntry,
} from "./application.js";
import { canonical, sha256, type KnowledgeDb } from "./types.js";
import { matchesTaskKnowledgeQuery } from "./multi-view-routes.js";
import { parseSearchQuery } from "../../text-search.js";

test("#2053 任务检索只匹配可见标题和逻辑键，通配符按字面量处理", () => {
  const row = { logical_key: "task-rule", pinned_title: "初始 v1_100%", current_title: "修订 V2", pinned_summary: "仅在正文" };
  for (const query of ["初始 V1", "_100%", "v2", "TASK-RULE"]) assert.ok(matchesTaskKnowledgeQuery(row, query));
  for (const query of ["初始%100", "修订_V2", "仅在正文"]) assert.ok(!matchesTaskKnowledgeQuery(row, query));
  const hidden = { ...row, current_title: null };
  assert.ok(!matchesTaskKnowledgeQuery(hidden, "修订"));
  assert.ok(matchesTaskKnowledgeQuery(hidden, "初始"));
  const missing = { ...hidden, pinned_title: null };
  assert.ok(!matchesTaskKnowledgeQuery(missing, "null"));
  assert.ok(matchesTaskKnowledgeQuery(missing, "rule"));
});

const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const JOB_ID = "22222222-2222-4222-8222-222222222222";
const CANVAS_ID = "33333333-3333-4333-8333-333333333333";
const ATTEMPT_ID = "44444444-4444-4444-8444-444444444444";
const GOVERNANCE_HASH = "a".repeat(64);

function makeEntry(
  idSuffix: string,
  overrides: Partial<KnowledgeSearchCatalogEntry> = {},
): KnowledgeSearchCatalogEntry {
  return {
    item_id: `00000000-0000-4000-8000-${idSuffix.padStart(12, "0")}`,
    owner_project_id: PROJECT_ID,
    version_id: `10000000-0000-4000-8000-${idSuffix.padStart(12, "0")}`,
    version: 1,
    kind: "memory",
    hash: idSuffix.padStart(64, "b").slice(0, 64),
    title: `条目 ${idSuffix}`,
    logical_key: `task/item-${idSuffix}`,
    keywords: [],
    ...overrides,
  };
}

function mockSearchDb(input: {
  snapshot: Record<string, unknown>;
  revokedVersionIds?: ReadonlySet<string>;
}): KnowledgeDb {
  const revoked = input.revokedVersionIds ?? new Set<string>();
  const tagged = async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const query = strings.join("?").replace(/\s+/gu, " ").trim();
    if (query.startsWith("SELECT j.project_id,j.canvas_id,j.status")) {
      return [{
        project_id: PROJECT_ID,
        canvas_id: CANVAS_ID,
        status: "running",
        lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
        agent_snapshot_json: input.snapshot,
        attempt_id: ATTEMPT_ID,
        cancel_requested: false,
        attempt_status: "active",
      }];
    }
    if (query.startsWith("SELECT v.id, v.sources_json FROM project_knowledge_versions")) {
      const versionId = String(values[0] ?? "");
      if (revoked.has(versionId)) return [];
      return [{ id: versionId, sources_json: [] }];
    }
    if (query.startsWith("SELECT 1 FROM project_knowledge_proposals")) {
      return [];
    }
    if (query.startsWith("INSERT INTO project_knowledge_search_hits")) {
      return [{ id: randomUUID() }];
    }
    throw new Error(`unexpected query in mockSearchDb: ${query}`);
  };
  return tagged as unknown as KnowledgeDb;
}

test("#1790 parseSearchQuery 正确拆分中英文空白、标点与 CJK/ASCII 边界", () => {
  assert.deepEqual(
    parseSearchQuery("project-a web pre-auth 敏感信息").terms.map((t) => t.raw),
    ["project-a", "web", "pre-auth", "敏感信息"],
  );
  assert.deepEqual(
    parseSearchQuery("web敏感信息，gateway/鉴权！").terms.map((t) => t.raw),
    ["web", "敏感信息", "gateway", "鉴权"],
  );
  assert.deepEqual(parseSearchQuery("   ").terms, []);
});

test("#1790 search_project_knowledge 多词空格中英文检索按词项召回并按相关性确定性排序", () => {
  const best = makeEntry("1", {
    title: "project-a Web 登录前敏感信息暴露面",
    logical_key: "task/project-a-pre-auth-leak",
    keywords: ["project-a", "web", "pre-auth"],
    summary: "梳理登录前未鉴权接口与前端包中的敏感信息。",
  });
  const partialTwo = makeEntry("2", {
    title: "project-a Web 路由清单",
    logical_key: "task/project-a-routes",
    keywords: ["project-a", "web"],
    summary: "整理主站公开路径。",
  });
  const summaryOnly = makeEntry("3", {
    title: "反向代理节点记录",
    logical_key: "task/proxy-notes",
    keywords: ["infra"],
    summary: "入口经过 pre_auth 网关转发至内网集群，需注意 header 透传。",
  });
  const unrelated = makeEntry("4", {
    title: "数据库备份与归档策略",
    logical_key: "task/db-backup",
    keywords: ["ops", "postgres"],
    summary: "每日凌晨执行物理备份。",
  });

  // 验收标准样例：空格分隔的中英文多词 query
  const ranked = filterAndRankKnowledgeCatalogEntries(
    [unrelated, summaryOnly, partialTwo, best],
    { query: "project-a web pre-auth 敏感信息" },
  );
  assert.deepEqual(
    ranked.map((entry) => entry.item_id),
    [best.item_id, partialTwo.item_id, summaryOnly.item_id],
    "应按命中词数降序召回，同时召回仅在 summary 命中 pre_auth（宽松分隔符）的条目，并排除无关条目",
  );

  // 无空格中文长短语次级召回（>=2 个不同二元组），同时单二元组不误命中
  const cjkHit = makeEntry("5", {
    title: "网关的鉴权逻辑可绕过",
    summary: "实测路径穿越导致鉴权跳过",
  });
  const cjkNoise = makeEntry("6", {
    title: "网关基础配置",
    summary: "默认超时 30s",
  });
  const cjkRanked = filterAndRankKnowledgeCatalogEntries([cjkNoise, cjkHit], { query: "网关鉴权绕过" });
  assert.deepEqual(cjkRanked.map((e) => e.item_id), [cjkHit.item_id]);

  // 完整短语匹配加权高于分散命中同词数
  const scattered = makeEntry("7", {
    title: "web 后台与 pre-auth 独立说明",
  });
  const exactPhrase = makeEntry("8", {
    title: "web pre-auth 完整指引",
  });
  const phraseRanked = filterAndRankKnowledgeCatalogEntries([scattered, exactPhrase], { query: "web pre-auth" });
  assert.deepEqual(phraseRanked.map((e) => e.item_id), [exactPhrase.item_id, scattered.item_id]);
});

test("#1790 冻结目录有界摘要严格受单条字符/字节与总字节数硬封顶", () => {
  const longCjk = "敏感信息".repeat(100);
  const single = truncateBoundedKnowledgeSummary(longCjk);
  assert.ok(single);
  assert.ok([...single].length <= KNOWLEDGE_CATALOG_SUMMARY_MAX_CHARS);
  assert.ok(Buffer.byteLength(single, "utf8") <= KNOWLEDGE_CATALOG_SUMMARY_MAX_BYTES);

  const memorySummary = extractBoundedKnowledgeSummary({
    kind: "memory",
    content: "  第一行\n\n  第二行  gateway-edge-01.internal  ",
  });
  assert.equal(memorySummary, "第一行 第二行 gateway-edge-01.internal");

  const skillSummary = extractBoundedKnowledgeSummary({
    kind: "skill",
    files: {
      "SKILL.md": "---\nname: web-recon\ndescription: Reuse verified web recon baseline\n---\n# Heading\nStep 1 check routes",
    },
  });
  assert.match(skillSummary ?? "", /Reuse verified web recon baseline/);
  assert.match(skillSummary ?? "", /Step 1 check routes/);

  // 总摘要字节硬封顶：预算耗尽后后续条目自动省略 summary，不膨胀快照
  const rows: Array<Omit<KnowledgeCatalogEntry, "summary">> = Array.from({ length: 10 }, (_, idx) => ({
    item_id: `00000000-0000-4000-8000-${String(idx + 1).padStart(12, "0")}`,
    owner_project_id: PROJECT_ID,
    version_id: `10000000-0000-4000-8000-${String(idx + 1).padStart(12, "0")}`,
    version: 1,
    kind: "memory",
    hash: String(idx + 1).padStart(64, "c").slice(0, 64),
    title: `条目 ${idx + 1}`,
    logical_key: `task/k-${idx + 1}`,
    keywords: [],
  }));
  const summariesByHash = new Map(rows.map((row) => [row.hash, "A".repeat(120)]));
  const capped = buildBoundedKnowledgeCatalogEntries(rows, summariesByHash, {
    maxEntryChars: 100,
    maxEntryBytes: 100,
    maxTotalSummaryBytes: 250,
  });
  const totalSummaryBytes = capped.reduce(
    (sum, entry) => sum + (entry.summary ? Buffer.byteLength(entry.summary, "utf8") : 0),
    0,
  );
  assert.equal(totalSummaryBytes, 200);
  assert.equal(capped.filter((entry) => entry.summary !== undefined).length, 2);
  assert.equal(capped[2]?.summary, undefined);
});

test("#1790 search_project_knowledge 支持省略 query 确定性分页浏览、游标签名与版本适用性不退化", async () => {
  const e1 = makeEntry("1", { title: "project-a Web 认证基线", keywords: ["web"], summary: "记录登录前边界" });
  const e2 = makeEntry("2", { title: "project-a pre-auth 敏感信息", keywords: ["pre-auth"], summary: "发现敏感信息端点" });
  const e3 = makeEntry("3", { title: "OpenHarmony 专用经验", keywords: ["sw:openharmony:16.0"], summary: "仅 16.0 适用" });
  const e4 = makeEntry("4", { title: "已撤销历史条目", keywords: ["web"], summary: "应被实时过滤" });
  const entries = [{ ...e1, prompt_visible: true }, e2, e3, e4];
  const catalog = { entries, hash: sha256(canonical(entries)) };

  const db = mockSearchDb({
    snapshot: {
      platform_tools: ["search_project_knowledge", "read_project_knowledge"],
      project_knowledge_catalog: catalog,
      environment: { software: "android", version: "16.0" },
    },
    revokedVersionIds: new Set([e4.version_id]),
  });

  const app = createProjectKnowledgeApplication({ db, governanceHash: GOVERNANCE_HASH });
  const invoke = (input: Record<string, unknown>) =>
    app.invoke({
      jobId: JOB_ID,
      projectId: PROJECT_ID,
      canvasId: CANVAS_ID,
      operationId: "search_project_knowledge",
      input,
      eventId: randomUUID(),
      tokenId: randomUUID(),
      idempotencyKey: null,
    });

  // 1. 省略 query 分页浏览：排除 sw:openharmony:16.0（不适用）与 e4（已撤销），分页无重复无遗漏
  const page1 = await invoke({ limit: 1 });
  assert.equal((page1.items as KnowledgeSearchCatalogEntry[]).length, 1);
  assert.equal((page1.items as KnowledgeSearchCatalogEntry[])[0]?.item_id, e1.item_id);
  assert.doesNotMatch(JSON.stringify(page1.items), /prompt_visible/, "提示计数标记不属于 Agent 搜索结果");
  assert.equal(typeof page1.next_cursor, "string");
  assert.match(String(page1.note), /item_id→item_ref/);
  assert.match(String(page1.note), /expected_hash/);
  assert.doesNotMatch(String(page1.note), /version_id|content_hash/);

  const page2 = await invoke({ limit: 1, cursor: page1.next_cursor });
  assert.equal((page2.items as KnowledgeSearchCatalogEntry[]).length, 1);
  assert.equal((page2.items as KnowledgeSearchCatalogEntry[])[0]?.item_id, e2.item_id);
  assert.equal(page2.next_cursor, null);

  // 2. 跨查询复用的游标与伪造游标均必须拒绝
  await assert.rejects(
    invoke({ query: "project-a", limit: 1, cursor: page1.next_cursor }),
    /cursor/i,
  );
  await assert.rejects(
    invoke({ limit: 1, cursor: Buffer.from(JSON.stringify([1, "forged"])).toString("base64url") }),
    /cursor/i,
  );

  // 3. 多词检索命中且相关性排序正确，同样翻页确定
  const multi = await invoke({ query: "project-a pre-auth 敏感信息", limit: 1 });
  assert.equal((multi.items as KnowledgeSearchCatalogEntry[])[0]?.item_id, e2.item_id);
  assert.ok(multi.next_cursor);
  const multiPage2 = await invoke({ query: "project-a pre-auth 敏感信息", limit: 1, cursor: multi.next_cursor });
  assert.equal((multiPage2.items as KnowledgeSearchCatalogEntry[])[0]?.item_id, e1.item_id);
  assert.equal(multiPage2.next_cursor, null);
});

test("#1790 freezeProjectKnowledgeCatalog 仅读取同项目非受限条目摘要，绝不读取跨项目授权或受限版本 CAS Blob", async () => {
  const FOREIGN_PROJECT_ID = "99999999-9999-4999-8999-999999999999";
  const localBody = Buffer.from(JSON.stringify({ kind: "memory", content: "本地项目可复用登录前边界摘要" }), "utf8");
  const localHash = sha256(localBody);
  const foreignBody = Buffer.from(JSON.stringify({ kind: "skill", files: { "SKILL.md": "源项目私有技能正文绝不能被拷贝" } }), "utf8");
  const foreignHash = sha256(foreignBody);
  const restrictedBody = Buffer.from(JSON.stringify({ kind: "memory", content: "受限送评私有内容绝不能进入目录摘要" }), "utf8");
  const restrictedHash = sha256(restrictedBody);

  const blobs = new Map<string, Buffer>([
    [sharedAssetBlobUri(localHash), localBody],
    [sharedAssetBlobUri(foreignHash), foreignBody],
    [sharedAssetBlobUri(restrictedHash), restrictedBody],
  ]);
  const existsCalls: string[] = [];
  const getCalls: string[] = [];
  setSharedAssetBlobStoreForTests({
    kind: "fs",
    exists: async (key) => { existsCalls.push(key); return blobs.has(key); },
    get: async (key) => { getCalls.push(key); return blobs.get(key)!; },
    put: async () => { throw new Error("unused"); },
    materializeLocal: async () => { throw new Error("unused"); },
  } satisfies BlobStore);

  let capturedSql = "";
  const mockDb = (async (strings: TemplateStringsArray) => {
    capturedSql = strings.join("?");
    return [
      {
        item_id: "00000000-0000-4000-8000-000000000001",
        owner_project_id: PROJECT_ID,
        version_id: "10000000-0000-4000-8000-000000000001",
        version: 1,
        kind: "memory",
        hash: localHash,
        title: "本地记忆",
        logical_key: "task/local-memory",
        keywords_json: ["web"],
        grant_id: null,
        blob_uri: sharedAssetBlobUri(localHash),
        bytes: localBody.length,
        prompt_visible: true,
      },
      {
        // 即使假想返回行意外带有 blob_uri，JS 双重防线也必须拦截跨项目 grant 条目。
        item_id: "00000000-0000-4000-8000-000000000002",
        owner_project_id: FOREIGN_PROJECT_ID,
        version_id: "10000000-0000-4000-8000-000000000002",
        version: 1,
        kind: "skill",
        hash: foreignHash,
        title: "跨项目授权技能",
        logical_key: "skill/foreign",
        keywords_json: ["granted"],
        grant_id: "20000000-0000-4000-8000-000000000002",
        blob_uri: sharedAssetBlobUri(foreignHash),
        bytes: foreignBody.length,
        prompt_visible: true,
      },
      {
        // 同项目跨共享 hash 的受限 closeout 版本不得挂摘要，也不得单独触发 CAS 读取。
        item_id: "00000000-0000-4000-8000-000000000003",
        owner_project_id: PROJECT_ID,
        version_id: "10000000-0000-4000-8000-000000000003",
        version: 1,
        kind: "memory",
        hash: restrictedHash,
        title: "受限送评版本",
        logical_key: "task/restricted",
        keywords_json: [],
        grant_id: null,
        blob_uri: sharedAssetBlobUri(restrictedHash),
        bytes: restrictedBody.length,
        prompt_visible: false,
      },
      {
        // 即使与本地普通条目共享同一内容 hash，跨项目授权条目也不得复用 summariesByHash。
        item_id: "00000000-0000-4000-8000-000000000004",
        owner_project_id: FOREIGN_PROJECT_ID,
        version_id: "10000000-0000-4000-8000-000000000004",
        version: 1,
        kind: "skill",
        hash: localHash,
        title: "同哈希跨项目技能",
        logical_key: "skill/foreign-same-hash",
        keywords_json: ["granted"],
        grant_id: "20000000-0000-4000-8000-000000000004",
        blob_uri: null,
        bytes: 0,
        prompt_visible: true,
      },
    ];
  }) as unknown as KnowledgeDb;

  try {
    const frozen = await freezeProjectKnowledgeCatalog(mockDb, PROJECT_ID);
    assert.equal(frozen.entries.length, 4);
    assert.deepEqual(frozen.entries.map(entry => entry.prompt_visible), [true, true, false, true]);
    assert.equal(frozen.entries[0]?.summary, "本地项目可复用登录前边界摘要");
    assert.equal(frozen.entries[1]?.summary, undefined);
    assert.equal(frozen.entries[2]?.summary, undefined);
    assert.equal(frozen.entries[3]?.summary, undefined);
    assert.deepEqual(existsCalls, [sharedAssetBlobUri(localHash)]);
    assert.deepEqual(getCalls, [sharedAssetBlobUri(localHash)]);
    // 校验 SQL 第二分支不关联 shared_asset_blobs
    const unionParts = capturedSql.split(/UNION ALL/iu);
    assert.equal(unionParts.length, 2);
    assert.doesNotMatch(unionParts[1] ?? "", /shared_asset_blobs/iu);
  } finally {
    setSharedAssetBlobStoreForTests(null);
  }
});
