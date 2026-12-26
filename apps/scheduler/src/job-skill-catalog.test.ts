import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { setSharedAssetBlobStoreForTests, type BlobStore } from "./blob-store/index.js";
import { contentHashOf, listAvailableSkillsFromCatalog, pullSkillFromCatalog, type SourceModule } from "./skill-sources.js";
import { countFrozenJobSkillCatalog, encodeSkillSourceManifest, freezeJobSkillCatalog, jobSkillCatalogStaleNotice, loadJobSkillCatalog, pullFrozenJobSkill, JobSkillCatalogError } from "./job-skill-catalog.js";
import { sharedAssetBlobUri } from "./blob-store/index.js";
import { listHubSkillSourceCatalog } from "./domains/project-skill-allowlist/catalog.js";
import { handleCapabilityDiscovery } from "./domains/capability-pack/discovery.js";

const PROJECT = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OTHER = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const HIDDEN = "33333333-3333-4333-8333-333333333333";

function skill(name: string, body: string): SourceModule {
  return { id: name, kind: "skill", plugin: "(root)", name, description: name, files: { "SKILL.md": body } };
}

type Source = { source_instance_id: string; id: string; name: string; enabled: boolean; trust_status: string; last_commit_sha: string; last_content_hash: string; catalog_json: SourceModule[]; catalog_snapshot_hash: string | null; revocation_epoch: string; synced_at: string | null; candidate_hash?: string | null };

const SYNCED_AT = "2026-11-06T00:00:00.000Z";
const NOW_MS = Date.parse("2026-11-06T06:00:00.000Z");

function fixture() {
  const blobs = new Map<string, Buffer>();
  const store: BlobStore = {
    kind: "fs",
    put: async (key, bytes) => { blobs.set(key, Buffer.from(bytes)); },
    get: async (key) => { const value = blobs.get(key); if (!value) throw new Error("missing blob"); return Buffer.from(value); },
    exists: async (key) => blobs.has(key),
    materializeLocal: async () => { throw new Error("unused"); },
  };
  setSharedAssetBlobStoreForTests(store);
  const sources: Source[] = [
    { source_instance_id: A, id: A, name: "A", enabled: true, trust_status: "trusted", last_commit_sha: "v1", last_content_hash: "", catalog_json: [skill("alpha", "v1")], catalog_snapshot_hash: null, revocation_epoch: "0", synced_at: SYNCED_AT },
    { source_instance_id: B, id: B, name: "B", enabled: true, trust_status: "trusted", last_commit_sha: "v1", last_content_hash: "", catalog_json: [skill("beta", "v1")], catalog_snapshot_hash: null, revocation_epoch: "0", synced_at: SYNCED_AT },
    { source_instance_id: HIDDEN, id: HIDDEN, name: "Hidden", enabled: true, trust_status: "trusted", last_commit_sha: "v1", last_content_hash: "", catalog_json: [skill("hidden", "private")], catalog_snapshot_hash: null, revocation_epoch: "0", synced_at: SYNCED_AT },
  ];
  for (const source of sources) {
    source.last_content_hash = contentHashOf(source.catalog_json);
    const bytes = encodeSkillSourceManifest({ sourceId: source.id, commitSha: source.last_commit_sha, catalog: source.catalog_json });
    const hash = createHash("sha256").update(bytes).digest("hex");
    source.catalog_snapshot_hash = hash;
    blobs.set(sharedAssetBlobUri(hash), bytes);
  }
  const bindings = new Map<string, { enabled: boolean; revocation_epoch: string }>([[HIDDEN, { enabled: false, revocation_epoch: "1" }]]);
  const db = (async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const query = strings.join("?");
    if (query.includes("FROM skill_sources ss") && query.includes("ORDER BY")) {
      return sources.filter((source) => source.enabled && source.trust_status === "trusted" && bindings.get(source.id)?.enabled !== false)
        .map((source) => ({ ...source, module_count: source.catalog_json.length, source_update_pending: Boolean(source.candidate_hash && source.candidate_hash !== source.catalog_snapshot_hash), project_revocation_epoch: bindings.get(source.id)?.revocation_epoch ?? "0" }));
    }
    if (query.includes("FROM skill_sources ss") && query.includes("WHERE ss.id =")) {
      const source = sources.find((item) => item.id === values[1]);
      if (!source) return [];
      return [{ ...source, project_revocation_epoch: bindings.get(source.id)?.revocation_epoch ?? "0", project_enabled: bindings.get(source.id)?.enabled ?? true }];
    }
    if (query.includes("INSERT INTO shared_asset_blobs")) return [];
    throw new Error(`unexpected query: ${query}`);
  }) as Parameters<typeof freezeJobSkillCatalog>[0];
  return { db, sources, bindings, blobs, store };
}

test("frozen catalog excludes hidden sources from total and pagination, and rejects cross scope", async () => {
  const { db } = fixture();
  try {
    const frozen = await freezeJobSkillCatalog(db, PROJECT);
    const loaded = await loadJobSkillCatalog(db, PROJECT, frozen);
    assert.deepEqual(loaded.map((source) => source.id), [A, B]);
    const page = listAvailableSkillsFromCatalog(loaded, { limit: 1 });
    assert.equal(page.total, 2);
    assert.equal(page.next_offset, 1);
    assert.equal(listAvailableSkillsFromCatalog(loaded, { query: "hidden" }).total, 0);
    assert.equal(pullSkillFromCatalog(loaded, `${HIDDEN}:hidden`, "0".repeat(64)).ok, false);
    await assert.rejects(loadJobSkillCatalog(db, OTHER, frozen), (error) => error instanceof JobSkillCatalogError && error.error_code === "JOB_SKILL_SCOPE_MISMATCH");
    await assert.rejects(loadJobSkillCatalog(db, PROJECT, undefined), (error) => error instanceof JobSkillCatalogError && error.error_code === "JOB_SKILL_CATALOG_MISSING");
  } finally { setSharedAssetBlobStoreForTests(null); }
});

test("source revocation affects only that source and survives disable then enable", async () => {
  const { db, sources } = fixture();
  try {
    const frozen = await freezeJobSkillCatalog(db, PROJECT);
    sources[0]!.enabled = false;
    sources[0]!.revocation_epoch = "1";
    const unrevoked = await loadJobSkillCatalog(db, PROJECT, frozen);
    assert.deepEqual(unrevoked.map((source) => source.id), [B]);
    const denied = pullFrozenJobSkill(frozen, unrevoked, `${A}:alpha`, "0".repeat(64));
    assert.equal(denied.ok, false);
    if (!denied.ok) assert.equal(denied.error_code, "KNOWLEDGE_REVOKED");
    const unknown = pullFrozenJobSkill(frozen, unrevoked, `${OTHER}:alpha`, "0".repeat(64));
    assert.equal(unknown.ok, false);
    if (!unknown.ok) assert.equal(unknown.error_code, "SKILL_NOT_FOUND");
    sources[0]!.enabled = true;
    assert.deepEqual((await loadJobSkillCatalog(db, PROJECT, frozen)).map((source) => source.id), [B]);
  } finally { setSharedAssetBlobStoreForTests(null); }
});

test("deleting and recreating the same source ID does not revive frozen Jobs", async () => {
  const { db, sources } = fixture();
  try {
    const frozen = await freezeJobSkillCatalog(db, PROJECT);
    sources[0]!.source_instance_id = OTHER;
    assert.deepEqual((await loadJobSkillCatalog(db, PROJECT, frozen)).map((source) => source.id), [B]);
  } finally { setSharedAssetBlobStoreForTests(null); }
});

test("later sync preserves old manifest bytes and CAS corruption fails closed", async () => {
  const { db, sources, blobs } = fixture();
  try {
    const frozen = await freezeJobSkillCatalog(db, PROJECT);
    sources[0]!.catalog_json = [skill("alpha", "v2")];
    sources[0]!.last_commit_sha = "v2";
    sources[0]!.catalog_snapshot_hash = null;
    const old = await loadJobSkillCatalog(db, PROJECT, frozen);
    const listed = listAvailableSkillsFromCatalog(old, { query: "alpha" });
    const pulled = pullSkillFromCatalog(old, listed.skills[0]!.selector, listed.skills[0]!.content_hash);
    assert.equal(pulled.ok && pulled.skill.files["SKILL.md"], "v1");
    const key = [...blobs.keys()][0]!;
    blobs.set(key, Buffer.from("tampered"));
    await assert.rejects(loadJobSkillCatalog(db, PROJECT, frozen), /hash|integrity/i);
    assert.notEqual(createHash("sha256").update(blobs.get(key)!).digest("hex"), frozen.sources[0]!.manifest_hash);
  } finally { setSharedAssetBlobStoreForTests(null); }
});

test("project disable and reenable cannot revive an older Job", async () => {
  const { db, bindings } = fixture();
  try {
    const frozen = await freezeJobSkillCatalog(db, PROJECT);
    bindings.set(A, { enabled: false, revocation_epoch: "1" });
    assert.deepEqual((await loadJobSkillCatalog(db, PROJECT, frozen)).map((source) => source.id), [B]);
    bindings.set(A, { enabled: true, revocation_epoch: "1" });
    assert.deepEqual((await loadJobSkillCatalog(db, PROJECT, frozen)).map((source) => source.id), [B]);
  } finally { setSharedAssetBlobStoreForTests(null); }
});

test("nonempty live catalog without synced CAS pointer fails Job creation", async () => {
  const { db, sources } = fixture();
  try {
    sources[0]!.catalog_snapshot_hash = null;
    await assert.rejects(freezeJobSkillCatalog(db, PROJECT), /snapshot missing|sync/i);
  } finally { setSharedAssetBlobStoreForTests(null); }
});

test("Hub summary and Capability discovery share the frozen revoked inventory", async () => {
  const { db, sources } = fixture();
  try {
    const frozen = await freezeJobSkillCatalog(db, PROJECT);
    sources[0]!.enabled = false;
    sources[0]!.revocation_epoch = "1";
    const summary = await listHubSkillSourceCatalog(db, PROJECT, frozen);
    assert.deepEqual(summary.map((item) => item.skill_source_id), [B]);
    const response = await handleCapabilityDiscovery({
      operation: "search_capabilities",
      payload: { query: "beta" },
      projectId: PROJECT,
      snapshot: { name: "audit", platform_tools: ["search_capabilities"], job_skill_catalog: frozen },
      db: db as never,
    });
    assert.equal(response.total, 1);
    const hidden = await handleCapabilityDiscovery({
      operation: "search_capabilities",
      payload: { query: "alpha" },
      projectId: PROJECT,
      snapshot: { name: "audit", platform_tools: ["search_capabilities"], job_skill_catalog: frozen },
      db: db as never,
    });
    assert.equal(hidden.total, 0);
  } finally { setSharedAssetBlobStoreForTests(null); }
});

test("revocation during CAS read is checked again before exposing files", async () => {
  const { db, sources, store } = fixture();
  try {
    const frozen = await freezeJobSkillCatalog(db, PROJECT);
    const originalGet = store.get.bind(store);
    store.get = async (key) => {
      if (key.endsWith(frozen.sources[0]!.manifest_hash!)) {
        sources[0]!.enabled = false;
        sources[0]!.revocation_epoch = "1";
      }
      return originalGet(key);
    };
    assert.deepEqual((await loadJobSkillCatalog(db, PROJECT, frozen)).map((source) => source.id), [B]);
  } finally { setSharedAssetBlobStoreForTests(null); }
});

test("revocation of an earlier source during a later source read is filtered", async () => {
  const { db, sources, store } = fixture();
  try {
    const frozen = await freezeJobSkillCatalog(db, PROJECT);
    const get = store.get.bind(store);
    store.get = async (key) => {
      if (key.endsWith(frozen.sources[1]!.manifest_hash!)) {
        sources[0]!.enabled = false;
        sources[0]!.revocation_epoch = "1";
      }
      return get(key);
    };
    assert.deepEqual((await loadJobSkillCatalog(db, PROJECT, frozen)).map((source) => source.id), [B]);
  } finally { setSharedAssetBlobStoreForTests(null); }
});

test("missing CAS bytes return a stable, sanitized catalog error", async () => {
  const { db, blobs } = fixture();
  try {
    const frozen = await freezeJobSkillCatalog(db, PROJECT);
    blobs.clear();
    await assert.rejects(loadJobSkillCatalog(db, PROJECT, frozen),
      (error) => error instanceof JobSkillCatalogError && error.error_code === "JOB_SKILL_CATALOG_INTEGRITY");
  } finally { setSharedAssetBlobStoreForTests(null); }
});

test("pending candidate is frozen only as an observation and never changes approved hashes or old Job reads", async () => {
  const { db, sources } = fixture();
  try {
    const approved = await freezeJobSkillCatalog(db, PROJECT, { nowMs: NOW_MS });
    sources[0]!.candidate_hash = "f".repeat(64);
    const pending = await freezeJobSkillCatalog(db, PROJECT, { nowMs: NOW_MS });
    assert.equal(pending.catalog_hash, approved.catalog_hash);
    assert.equal(pending.sources[0]!.manifest_hash, approved.sources[0]!.manifest_hash);
    assert.equal(pending.sources[0]!.commit_sha, approved.sources[0]!.commit_sha);
    assert.equal(pending.sources[0]!.source_update_pending, true);
    assert.equal(pending.sources[0]!.source_synced_at, SYNCED_AT);
    assert.match(jobSkillCatalogStaleNotice(pending) ?? "", /待审批候选/);
    assert.deepEqual((await loadJobSkillCatalog(db, PROJECT, pending))[0]!.catalog, sources[0]!.catalog_json);
    // Old snapshots omitted the observation; their existing hash stays readable.
    const historical = { ...approved, sources: approved.sources.map(({ source_update_pending: _pending, ...identity }) => identity) };
    assert.deepEqual(await loadJobSkillCatalog(db, PROJECT, historical), await loadJobSkillCatalog(db, PROJECT, approved));
    // Even changed observational metadata cannot enlarge the grant or corrupt identity hash.
    const observationsOnly = { ...pending, sources: pending.sources.map(source => ({ ...source, source_update_pending: false })) };
    assert.deepEqual(await loadJobSkillCatalog(db, PROJECT, observationsOnly), await loadJobSkillCatalog(db, PROJECT, approved));
  } finally { setSharedAssetBlobStoreForTests(null); }
});

test("#954 快照冻结 Skill 目录新鲜度，陈旧时不阻断但给出 warning 文案", async () => {
  const { db, sources } = fixture();
  try {
    const fresh = await freezeJobSkillCatalog(db, PROJECT, { staleAfterDays: 7, nowMs: NOW_MS });
    assert.equal(fresh.stale, false);
    assert.equal(fresh.stale_after_days, 7);
    assert.equal(fresh.max_age_seconds, 6 * 3600);
    assert.deepEqual(fresh.sources.map((source) => source.age_seconds), [21_600, 21_600]);
    assert.deepEqual(fresh.sources.map((source) => source.source_synced_at), [SYNCED_AT, SYNCED_AT]);
    assert.equal(jobSkillCatalogStaleNotice(fresh), null);
    // 新鲜度是证据、不是身份：同一份冻结输入在不同时间必须得到同一个 catalog_hash。
    const later = await freezeJobSkillCatalog(db, PROJECT, {
      staleAfterDays: 7,
      nowMs: Date.parse("2026-11-06T06:00:05.000Z"),
    });
    assert.equal(later.catalog_hash, fresh.catalog_hash);
    assert.notEqual(later.sources[0]!.age_seconds, fresh.sources[0]!.age_seconds);
    // 身份字段变化仍然破坏完整性校验。
    await assert.rejects(
      loadJobSkillCatalog(db, PROJECT, {
        ...fresh,
        sources: [fresh.sources[0]!, { ...fresh.sources[1]!, commit_sha: "tampered" }],
      }),
      (error) => error instanceof JobSkillCatalogError && error.error_code === "JOB_SKILL_CATALOG_INTEGRITY",
    );

    const stale = await freezeJobSkillCatalog(db, PROJECT, {
      staleAfterDays: 7,
      nowMs: Date.parse("2026-12-06T00:00:00.000Z"),
    });
    assert.equal(stale.stale, true);
    assert.equal(stale.max_age_seconds, 30 * 86_400);
    assert.match(jobSkillCatalogStaleNotice(stale) ?? "", /30 天未刷新/);
    // 陈旧只是证据：目录仍可读，不改变准入。
    assert.deepEqual((await loadJobSkillCatalog(db, PROJECT, stale)).map((source) => source.id), [A, B]);

    sources[0]!.synced_at = null;
    const neverSynced = await freezeJobSkillCatalog(db, PROJECT, { staleAfterDays: 7, nowMs: NOW_MS });
    assert.equal(neverSynced.stale, true);
    assert.equal(neverSynced.sources[0]!.age_seconds, null);
    assert.match(jobSkillCatalogStaleNotice(neverSynced) ?? "", /从未成功同步/);
  } finally { setSharedAssetBlobStoreForTests(null); }
});

test("countFrozenJobSkillCatalog aggregates valid nonempty sources and fails closed on invalid snapshots", async () => {
  const { db, sources } = fixture();
  try {
    // 增加一个 0 模块源与一个多模块源，核对只计入非空源并汇总模块数
    sources[0]!.catalog_json = [skill("alpha-1", "v1"), skill("alpha-2", "v1")];
    sources[0]!.last_content_hash = contentHashOf(sources[0]!.catalog_json);
    const bytesA = encodeSkillSourceManifest({ sourceId: sources[0]!.id, commitSha: sources[0]!.last_commit_sha, catalog: sources[0]!.catalog_json });
    sources[0]!.catalog_snapshot_hash = createHash("sha256").update(bytesA).digest("hex");
    sources[1]!.catalog_json = [];
    sources[1]!.last_content_hash = contentHashOf([]);
    const bytesB = encodeSkillSourceManifest({ sourceId: sources[1]!.id, commitSha: sources[1]!.last_commit_sha, catalog: [] });
    sources[1]!.catalog_snapshot_hash = createHash("sha256").update(bytesB).digest("hex");

    const frozen = await freezeJobSkillCatalog(db, PROJECT, { staleAfterDays: 7, nowMs: NOW_MS });
    assert.deepEqual(countFrozenJobSkillCatalog(frozen, PROJECT), { sourceCount: 1, moduleCount: 2 });
    assert.deepEqual(countFrozenJobSkillCatalog(frozen), { sourceCount: 1, moduleCount: 2 });

    // 观测字段变化不影响计数
    const withObs = {
      ...frozen,
      stale: true,
      sources: frozen.sources.map((s) => ({ ...s, source_update_pending: true, age_seconds: 9999 })),
    };
    assert.deepEqual(countFrozenJobSkillCatalog(withObs, PROJECT), { sourceCount: 1, moduleCount: 2 });

    // 跨项目、篡改 hash、缺损/非法 manifest_hash、非法 module_count、非空 extensions 一律 fail closed
    assert.deepEqual(countFrozenJobSkillCatalog(frozen, OTHER), { sourceCount: 0, moduleCount: 0 });
    assert.deepEqual(countFrozenJobSkillCatalog({ ...frozen, catalog_hash: "0".repeat(64) }, PROJECT), { sourceCount: 0, moduleCount: 0 });
    assert.deepEqual(countFrozenJobSkillCatalog(undefined, PROJECT), { sourceCount: 0, moduleCount: 0 });
    assert.deepEqual(countFrozenJobSkillCatalog(null, PROJECT), { sourceCount: 0, moduleCount: 0 });
    assert.deepEqual(countFrozenJobSkillCatalog({ ...frozen, extensions: [frozen.sources[0]!] }, PROJECT), { sourceCount: 0, moduleCount: 0 });
    assert.deepEqual(
      countFrozenJobSkillCatalog({
        ...frozen,
        sources: [{ ...frozen.sources[0]!, manifest_hash: "invalid" }],
      }, PROJECT),
      { sourceCount: 0, moduleCount: 0 },
    );
    assert.deepEqual(
      countFrozenJobSkillCatalog({
        ...frozen,
        sources: [{ ...frozen.sources[0]!, manifest_hash: null }],
      }, PROJECT),
      { sourceCount: 0, moduleCount: 0 },
    );
    assert.deepEqual(
      countFrozenJobSkillCatalog({
        ...frozen,
        sources: [{ ...frozen.sources[0]!, module_count: -1 }],
      }, PROJECT),
      { sourceCount: 0, moduleCount: 0 },
    );
    assert.deepEqual(
      countFrozenJobSkillCatalog({
        ...frozen,
        sources: [{ ...frozen.sources[0]!, module_count: 1.5 }],
      }, PROJECT),
      { sourceCount: 0, moduleCount: 0 },
    );
  } finally { setSharedAssetBlobStoreForTests(null); }
});
