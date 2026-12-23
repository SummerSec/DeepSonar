import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import {
  buildBoundedKnowledgeCatalogEntries,
  extractBoundedKnowledgeSummary,
  KNOWLEDGE_CATALOG_SUMMARY_MAX_BYTES,
  KNOWLEDGE_CATALOG_SUMMARY_MAX_CHARS,
  truncateBoundedKnowledgeSummary,
  type KnowledgeCatalogEntry,
} from "./catalog-snapshot.js";
import {
  createProjectKnowledgeApplication,
  filterAndRankKnowledgeCatalogEntries,
  type KnowledgeSearchCatalogEntry,
} from "./application.js";
import { canonical, sha256, type KnowledgeDb } from "./types.js";
import { parseSearchQuery } from "../../text-search.js";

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
  const entries = [e1, e2, e3, e4];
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
