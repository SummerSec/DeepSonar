import assert from "node:assert/strict";
import test from "node:test";
import postgres from "postgres";
import {
  compareFindingFeatures, extractFindingFeatures, IDENTITY_FIELDS, lexicalSimilarity,
  normalizeLexicalText, rankLexicalCandidates, sourceInputDigest,
  type FindingFeatureSource, type FindingFeatures,
} from "./model.js";
import { lexicalFeatures, LEXICAL_RESULT_LIMIT, LEXICAL_SCAN_LIMIT, type DeclarationRow } from "./lexical-search.js";
import { CANDIDATE_RULE_VERSION, loadCandidateSourcesBatch } from "./candidate-source.js";
import {
  prepareCandidateWindow, processCandidateBatch, rankCandidateWindowForSubject,
  type CandidateWindowRow,
} from "./candidate-store.js";
import { startFindingFeatureWorker } from "./worker.js";

/** Synthetic behavior fixtures only; not human labels or an association-quality dataset. */
function source(id: string, title = "alpha beta"): FindingFeatureSource {
  return {
    id, project_id: "project-a", job_id: `job-${id}`, canvas_id: `canvas-${id}`,
    artifact_id: `artifact-${id}`, artifact_revision: 1, title,
    location: null, summary: null, profile: "security.vulnerability", category: "CWE-89",
    source_digest: `v1:${"a".repeat(64)}`, updated_at: "2026-10-29T00:00:00.000Z",
    evidence_refs_json: ["evidence:synthetic"], artifact_evidence: [{ id: "evidence-id", status: "submitted" }],
  };
}
function features(id: string, title?: string): FindingFeatures {
  return extractFindingFeatures(source(id, title));
}
// Only tests construct trusted values. Production extraction intentionally has no authority adapter.
function withIdentity(value: FindingFeatures, field: typeof IDENTITY_FIELDS[number], identity: string): FindingFeatures {
  return {
    ...value, identity: { ...value.identity, [field]: { value: identity,
      source: { kind: "frozen_target", ref: "synthetic:authority", revision: "fixture-v1" } } },
  };
}

test("feature extraction records declarations without inventing target or evidence authority", () => {
  const input = source("a", "tenant prod service 127.0.0.1 commit deadbeef CWE-89");
  input.location = "/search?q=1:42";
  input.summary = "The SQL query flows from q to a concatenation; model asserts same root cause.";
  const extracted = extractFindingFeatures(input);
  assert.ok(IDENTITY_FIELDS.every((field) => extracted.identity[field] === null));
  assert.equal(extracted.declared.location, input.location);
  assert.equal(extracted.declared.category, "CWE-89");
  assert.equal(extracted.artifact_revision, 1);
  assert.ok(extracted.provenance.every((item) => item.kind !== "authoritative"));
  assert.ok(!JSON.stringify(extracted).includes("evidence:synthetic"), "evidence content/ref does not leak via features");
});

test("source digests ignore object property order but change on source/evidence versions", () => {
  const input = source("a");
  const reordered = Object.fromEntries(Object.entries(input).reverse()) as unknown as FindingFeatureSource;
  assert.equal(sourceInputDigest(input), sourceInputDigest(reordered));
  assert.notEqual(sourceInputDigest(input), sourceInputDigest({ ...input, artifact_revision: 2 }));
  assert.notEqual(sourceInputDigest(input), sourceInputDigest({ ...input, updated_at: "2026-10-29T00:00:01.000Z" }));
  assert.notEqual(sourceInputDigest(input), sourceInputDigest({ ...input, artifact_evidence: [] }));
  assert.notEqual(sourceInputDigest(input), sourceInputDigest({ ...input, title: "new source" }));
  assert.equal(extractFindingFeatures(input).source_digest, sourceInputDigest(input));
});

test("Unicode and literal location differences survive normalization", () => {
  const a = features("a", "搜索参数导致数据库查询注入");
  const b = features("b", "搜索参数导致数据库查询注入");
  assert.equal(normalizeLexicalText(" ＡＢＣ　搜索 "), "abc 搜索");
  assert.ok(a.lexical.tokens.some((token) => token.includes("搜索")));
  assert.equal(lexicalSimilarity(a, b), 1);
  const one = extractFindingFeatures({ ...source("one"), location: "/search?q=1:42" });
  const two = extractFindingFeatures({ ...source("two"), location: "/search?q=2:43" });
  assert.notEqual(one.lexical.location, two.lexical.location, "no invented route template or discarded parameter/line");
});

test("unknown equality and same CWE are insufficient for identity", () => {
  const a = features("a", "alpha");
  const b = features("b", "omega");
  const decision = compareFindingFeatures(a, b);
  assert.equal(decision.kind, "insufficient_information");
  assert.deepEqual(decision.matched_fields, ["declared.category"]);
  assert.deepEqual(decision.missing_fields, [...IDENTITY_FIELDS]);
  const identical = compareFindingFeatures(a, features("c", "alpha"));
  assert.equal(identical.kind, "similar", "identical title never becomes identity evidence");
  assert.equal(identical.reason, "lexical_overlap_only");
});

test("synthetic authority conflicts forbid same-issue and cross-version continuity is unknown", () => {
  for (const field of ["tenant", "service", "asset", "environment", "parameter", "permission_boundary", "root_cause"] as const) {
    const result = compareFindingFeatures(withIdentity(features("a"), field, "a"), withIdentity(features("b"), field, "b"));
    assert.equal(result.kind, "distinct", field);
    assert.deepEqual(result.conflicts, [field]);
  }
  const versions = compareFindingFeatures(withIdentity(features("a"), "version", "commit-a"), withIdentity(features("b"), "version", "commit-b"));
  assert.equal(versions.kind, "insufficient_information");
  assert.equal(versions.reason, "version_continuity_unknown");
  assert.deepEqual(versions.conflicts, ["version"]);
});

test("v1 strong relation gate remains closed even for synthetic matching authority", () => {
  let a = features("a");
  let b = features("b");
  for (const field of IDENTITY_FIELDS) {
    a = withIdentity(a, field, "matching-fixture");
    b = withIdentity(b, field, "matching-fixture");
  }
  const decision = compareFindingFeatures(a, b);
  assert.equal(decision.kind, "similar");
  assert.equal(decision.reason, "lexical_overlap_only");
  assert.deepEqual(decision.missing_fields, []);
  assert.deepEqual(decision.source_digests, [a.source_digest, b.source_digest]);
});

test("pair comparisons never infer transitive similarity", () => {
  const a = features("a", "alpha beta");
  const b = features("b", "alpha beta gamma delta");
  const c = features("c", "gamma delta");
  assert.equal(compareFindingFeatures(a, b).kind, "similar");
  assert.equal(compareFindingFeatures(b, c).kind, "similar");
  assert.equal(compareFindingFeatures(a, c).kind, "insufficient_information");
});

test("candidate scoring is bounded, deterministic, explicit about truncation and project scoped", () => {
  const subject = features("subject");
  const a = features("a");
  const b = features("b");
  const other = { ...features("other"), project_id: "another-project" };
  const ranked = rankLexicalCandidates(subject, [b, a, subject, other], { limit: 1, scanBudget: 4 });
  assert.deepEqual(ranked.candidates, [{ finding_id: "a", score: 1 }]);
  assert.equal(ranked.truncated, true);
  assert.equal(ranked.examined, 4);
  const limited = rankLexicalCandidates(subject, [a, b], { limit: 50, scanBudget: 1 });
  assert.equal(limited.truncated, true);
  assert.equal(limited.examined, 1);
  assert.throws(() => rankLexicalCandidates(subject, [a], { limit: 51, scanBudget: 1000 }), /invalid candidate budget/);
  assert.throws(() => rankLexicalCandidates(subject, [a], { limit: 1, scanBudget: 1001 }), /invalid candidate budget/);
  const denied = compareFindingFeatures(subject, other);
  assert.equal(denied.kind, "insufficient_information");
  assert.equal(denied.reason, "project_scope_mismatch");
});

test("lexical input and token truncation are surfaced and source remains fully hashed", () => {
  const input = source("a", "alpha ".repeat(4000));
  const extracted = extractFindingFeatures(input);
  assert.equal(extracted.lexical.truncated, true);
  assert.ok(extracted.lexical.title.length <= 16000);
  assert.ok(extracted.lexical.tokens.length <= 2000);
  assert.notEqual(extracted.source_digest, sourceInputDigest({ ...input, title: input.title + "tail-change" }));
});


test("mixed and equally obsolete feature versions cannot produce a relationship conclusion", () => {
  const current = features("current");
  const oldExtractor = { ...features("old-extractor"), extractor_version: "project-finding-features/obsolete" };
  const oldNormalization = { ...features("old-normalization"), normalization_version: "ascii/obsolete" };
  const conflicting = withIdentity(current, "tenant", "tenant-current");
  const oldConflicting = withIdentity(oldExtractor, "tenant", "tenant-old");
  for (const [left, right] of [
    [current, oldExtractor], [oldExtractor, current], [current, oldNormalization], [oldNormalization, current],
    [oldExtractor, oldExtractor], [oldNormalization, oldNormalization], [conflicting, oldConflicting],
  ]) {
    const decision = compareFindingFeatures(left, right);
    assert.equal(decision.kind, "insufficient_information");
    assert.equal(decision.reason, "feature_version_mismatch");
    assert.deepEqual(decision.matched_fields, []);
    assert.deepEqual(decision.conflicts, [], "obsolete authority is not reliable conflict evidence");
  }
});

test("candidate ranking excludes obsolete features and rejects an obsolete subject without scoring", () => {
  const subject = features("subject");
  const oldExtractor = { ...features("old-extractor"), extractor_version: "project-finding-features/obsolete" };
  const oldNormalization = { ...features("old-normalization"), normalization_version: "ascii/obsolete" };
  const compatible = features("compatible");
  const ranked = rankLexicalCandidates(subject, [oldExtractor, compatible, oldNormalization], { limit: 10, scanBudget: 10 });
  assert.deepEqual(ranked.candidates, [{ finding_id: "compatible", score: 1 }]);
  assert.equal(ranked.examined, 3);
  assert.equal(ranked.excluded_version_count, 2);
  assert.equal(ranked.subject_version_compatible, true);
  assert.equal(ranked.truncated, false);
  for (const obsolete of [oldExtractor, oldNormalization]) {
    const rejected = rankLexicalCandidates(obsolete, [compatible, oldExtractor, oldNormalization], { limit: 10, scanBudget: 10 });
    assert.deepEqual(rejected.candidates, []);
    assert.equal(rejected.examined, 0);
    assert.equal(rejected.subject_version_compatible, false);
  }
});

test("candidate 共享 128 窗预分词与倒排排序与原逐条全窗计算逐位等价且显著提速", () => {
  const projectId = "00000000-0000-4000-8000-000000000128";
  const canvasId = "00000000-0000-4000-8000-000000000228";
  const themes = [
    { title: "中文 搜索 参数 注入 越界读取", location: "src/search/query.ts:42", summary: "未校验查询参数导致拼接注入与越界", category: "injection" },
    { title: "认证 会话 令牌 固定 绕过", location: "src/auth/session.ts:88", summary: "登录后未轮换会话标识造成固定攻击", category: "auth" },
    { title: "模板 引擎 服务端 反射 注入", location: "src/view/render.ts:19", summary: "用户输入直接拼接进模板上下文", category: "xss" },
    { title: "文件 路径 遍历 任意 敏感读取", location: "src/files/download.ts:64", summary: "相对路径未规范化逃逸根目录", category: "lfi" },
    { title: "音频 解码 缓冲 堆溢出 崩溃", location: "src/media/audio.cc:210", summary: "长度字段整数溢出导致堆写越界", category: "memory" },
  ];

  const windowRows: CandidateWindowRow[] = Array.from({ length: LEXICAL_SCAN_LIMIT + 1 }, (_, i) => {
    const theme = themes[i % themes.length]!;
    return {
      id: `77300000-0000-0000-0000-${String(i + 1).padStart(12, "0")}`,
      project_id: projectId,
      job_id: `77310000-0000-0000-0000-${String((i % 20) + 1).padStart(12, "0")}`,
      canvas_id: canvasId,
      title: `${theme.title} 变体${i % 7}`,
      location: theme.location,
      summary: `${theme.summary} 细节批次 ${i % 11}`,
      profile: "security.vulnerability",
      category: i % 9 === 0 ? null : theme.category,
      updated_at: "2026-12-24T00:00:00.000000Z",
      declaration_stamp: String(i + 1).padStart(64, "a"),
      text_truncated: false,
      valid_chain: i !== 13,
    };
  });
  const subjects: DeclarationRow[] = Array.from({ length: 120 }, (_, idx) => {
    const base = windowRows[idx % LEXICAL_SCAN_LIMIT]!;
    return {
      id: `77400000-0000-0000-0000-${String(idx + 1).padStart(12, "0")}`,
      project_id: projectId,
      job_id: `77310000-0000-0000-0000-${String((idx % 20) + 1).padStart(12, "0")}`,
      canvas_id: canvasId,
      title: base.title,
      location: base.location,
      summary: base.summary,
      profile: base.profile,
      category: base.category,
      updated_at: base.updated_at,
      declaration_stamp: String(idx + 500).padStart(64, "b"),
      text_truncated: false,
    };
  });

  // 参考旧路径：每条 subject 重复提取 128 窗特征并全窗排序
  const naiveStart = performance.now();
  const naiveResults = subjects.map((subjectRow) => {
    const subjectFeatures = lexicalFeatures(subjectRow);
    const window = windowRows.slice(0, LEXICAL_SCAN_LIMIT);
    const eligible = window.filter((row) => row.valid_chain && row.id !== subjectRow.id && row.job_id !== subjectRow.job_id);
    const features = eligible.map(lexicalFeatures);
    const ranked = rankLexicalCandidates(subjectFeatures, features, { limit: LEXICAL_RESULT_LIMIT, scanBudget: LEXICAL_SCAN_LIMIT });
    return {
      subject_digest: subjectFeatures.source_digest,
      examined: window.length,
      rank_truncated: ranked.truncated,
      items: ranked.candidates.map((candidate) => {
        const index = eligible.findIndex((row) => row.id === candidate.finding_id);
        const row = eligible[index]!;
        const feature = features[index]!;
        const comparison = compareFindingFeatures(subjectFeatures, feature);
        return {
          finding_id: row.id,
          lexical_digest: feature.source_digest,
          kind: comparison.kind === "similar" ? "similar" as const : "insufficient_information" as const,
          matched_fields: comparison.matched_fields,
          score: candidate.score,
        };
      }),
    };
  });
  const naiveMs = performance.now() - naiveStart;

  // 新路径：共享一次 128 窗预分词 + 词元倒排
  const fastStart = performance.now();
  const preparedWindow = prepareCandidateWindow(windowRows);
  const fastResults = subjects.map((subjectRow) =>
    rankCandidateWindowForSubject(subjectRow, lexicalFeatures(subjectRow), preparedWindow),
  );
  const fastMs = performance.now() - fastStart;

  let exactDiffs = 0;
  for (let i = 0; i < subjects.length; i += 1) {
    if (JSON.stringify(naiveResults[i]) !== JSON.stringify(fastResults[i])) exactDiffs += 1;
  }
  assert.equal(exactDiffs, 0, "共享 128 窗倒排排序结果必须与原逐条实现逐位完全一致");
  assert.ok(naiveMs > fastMs * 5, `共享 128 窗应显著加速 CPU（naive=${naiveMs.toFixed(1)}ms, fast=${fastMs.toFixed(1)}ms）`);
});

test("processCandidateBatch 使用共享 128 窗、批量 FOR SHARE 与 UNNEST 写入并过滤并发过期快照", async () => {
  const project = "77500000-0000-4000-8000-000000000001";
  const canvas = "77500000-0000-4000-8000-000000000002";
  const generation = "77500000-0000-4000-8000-000000000003";
  const ids = [
    "77500000-0000-4000-8000-000000000101",
    "77500000-0000-4000-8000-000000000102",
    "77500000-0000-4000-8000-000000000103",
  ];
  const jobs = [
    "77500000-0000-4000-8000-000000000201",
    "77500000-0000-4000-8000-000000000202",
    "77500000-0000-4000-8000-000000000203",
  ];

  let lockObserved = false;
  const queries: Array<{ sql: string; values: unknown[] }> = [];
  const makeBatchRow = (idx: number, mutatedSummary?: string) => ({
    id: ids[idx]!,
    project_id: project,
    job_id: jobs[idx]!,
    canvas_id: canvas,
    artifact_id: null,
    artifact_revision: null,
    title: "中文 搜索 参数 注入",
    location: "src/shared.ts:10",
    summary: mutatedSummary ?? "相同的声明内容",
    profile: "security.vulnerability",
    category: "injection",
    source_digest: null,
    updated_at: "2026-12-24T00:00:00.000000Z",
    evidence_refs_json: [],
    artifact_evidence: { artifact_status: null, artifact_updated_at: null, evidence: [] },
    decl_title: "中文 搜索 参数 注入",
    decl_location: "src/shared.ts:10",
    decl_summary: mutatedSummary ?? "相同的声明内容",
    declaration_stamp: mutatedSummary ? "f".repeat(64) : String(idx + 1).padStart(64, "c"),
    text_truncated: false,
  });

  const execSql = (strings: TemplateStringsArray, ...values: unknown[]) => {
    const sql = strings.join("?");
    queries.push({ sql, values });
    if (sql.includes("FROM platform_upgrade_state")) {
      return Promise.resolve([{ phase: "active", generation: "", runtime_role: "", target_version: "", current_role: "postgres" }]);
    }
    if (sql.includes("FROM project_finding_candidate_scan")) return Promise.resolve([]);
    if (sql.includes("FROM project_finding_candidate_work") && sql.includes("FOR UPDATE SKIP LOCKED")) {
      return Promise.resolve([{ project_id: project, generation, active_generation: null, rule_version: CANDIDATE_RULE_VERSION, cursor_id: null, status: "pending" }]);
    }
    if (sql.includes("SELECT id FROM findings WHERE project_id=") && sql.includes("LIMIT")) {
      return Promise.resolve(ids.map((id) => ({ id })));
    }
    if (sql.includes("WITH source_window AS MATERIALIZED")) {
      return Promise.resolve(ids.map((id, idx) => ({
        id,
        project_id: project,
        job_id: jobs[idx]!,
        canvas_id: canvas,
        title: "中文 搜索 参数 注入",
        location: "src/shared.ts:10",
        summary: "相同的声明内容",
        profile: "security.vulnerability",
        category: "injection",
        updated_at: "2026-12-24T00:00:00.000000Z",
        declaration_stamp: String(idx + 1).padStart(64, "c"),
        text_truncated: false,
        valid_chain: true,
      })));
    }
    if (sql.includes("FOR SHARE") && sql.includes("=ANY(")) {
      lockObserved = true;
      return Promise.resolve(ids.map((id) => ({ id })));
    }
    if (sql.includes("AS decl_title") && sql.includes("= ANY(")) {
      const requested = values.find((value): value is string[] => Array.isArray(value)) ?? [];
      return Promise.resolve(requested.map((reqId) => {
        const idx = ids.indexOf(reqId);
        return makeBatchRow(idx, lockObserved && idx === 2 ? "并发写入的新摘要" : undefined);
      }));
    }
    return Promise.resolve([]);
  };

  const fakeTx = Object.assign(execSql, {
    savepoint: async <T>(fn: (sp: typeof fakeTx) => Promise<T>) => fn(fakeTx),
  });
  const fakeDb = {
    begin: async <T>(fn: (tx: typeof fakeTx) => Promise<T>) => fn(fakeTx),
  };

  const processed = await processCandidateBatch(fakeDb as never, () => true);
  assert.equal(processed, 3);
  assert.equal(queries.filter((q) => q.sql.includes("WITH source_window AS MATERIALIZED")).length, 1, "整批只查询 1 次共享 128 窗");
  const shareLocks = queries.filter((q) => q.sql.includes("ORDER BY id FOR SHARE"));
  assert.equal(shareLocks.length, 1, "整批合并为 1 次批量 FOR SHARE 锁定");
  assert.deepEqual(shareLocks[0]!.values[1], [...ids].sort(), "批量 FOR SHARE 必须按规范 UUID 升序加锁");

  const edgeInserts = queries.filter((q) => q.sql.includes("INSERT INTO project_finding_candidate_edges"));
  assert.equal(edgeInserts.length, 1, "所有候选边合并为 1 条 UNNEST 写入");
  const edgeArrays = edgeInserts[0]!.values.filter((value): value is string[] => Array.isArray(value));
  assert.deepEqual(edgeArrays[0], [ids[0]], "对称边去重且并发过期的 ids[2] 关联边被过滤");
  assert.deepEqual(edgeArrays[1], [ids[1]]);

  const sourceInserts = queries.filter((q) => q.sql.includes("INSERT INTO project_finding_candidate_sources"));
  assert.equal(sourceInserts.length, 1, "所有来源检查点合并为 1 条 UNNEST 写入");
  const sourceArrays = sourceInserts[0]!.values.filter((value): value is string[] => Array.isArray(value));
  assert.deepEqual(sourceArrays[0], [ids[0], ids[1]], "并发过期的 ids[2] 来源检查点不得写入");
});

test("startFindingFeatureWorker 在 processed > 0 时连续立即 drain，空闲时回退退避且支持及时停止", async () => {
  const remaining = [5, 5, 2, 0];
  const tickTimestamps: number[] = [];
  let candidateCalls = 0;

  let resolveIdle!: () => void;
  const idleReached = new Promise<void>((resolve) => {
    resolveIdle = resolve;
  });

  const stop = startFindingFeatureWorker({
    idleDelayMs: 60_000,
    processFeatureBatch: async () => 0,
    processCandidateBatch: async () => {
      tickTimestamps.push(performance.now());
      const next = remaining[candidateCalls] ?? 0;
      candidateCalls += 1;
      if (next === 0) resolveIdle();
      return next;
    },
    processStrongRelationBatch: async () => {
      if (candidateCalls === 1) throw new Error("isolated queue failure");
      return 0;
    },
  });

  await idleReached;
  stop();

  assert.equal(candidateCalls, 4, "3 批积压 + 1 批空闲探测必须连续 drain 完毕");
  const totalDrainMs = tickTimestamps[3]! - tickTimestamps[0]!;
  assert.ok(totalDrainMs < 500, `连续 drain 不应触发 2s 退避睡眠，实际耗时=${totalDrainMs.toFixed(1)}ms`);
});

test("后台回收只在限时事务通过维护身份校验后探测，停止后不告警或续跑", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const warnings = t.mock.method(console, "warn", () => {});
  const db = postgres({ host: "127.0.0.1" });
  t.after(() => db.end());
  const state = { phase: "preparing", generation: "", runtime_role: "", target_version: "", current_role: "postgres" };
  const transactions: string[][] = [];
  type Query = (strings: TemplateStringsArray | string) => unknown;
  t.mock.method(db, "begin", async (run: (tx: Query) => Promise<unknown>) => {
    const statements: string[] = [];
    transactions.push(statements);
    function query(strings: TemplateStringsArray | string) {
      if (typeof strings === "string") return strings;
      const text = strings.join("?").trim();
      if (!text || /^(least|greatest|EXISTS)/u.test(text)) return text;
      if (text.startsWith("SET LOCAL")) { statements.push(text); return []; }
      if (text.includes("FROM platform_upgrade_state") && text.endsWith("FOR SHARE")) {
        statements.push("维护身份");
        return [state];
      }
      if (text.startsWith("WITH page AS MATERIALIZED")) {
        statements.push("旧代探测");
        stop();
        throw new Error("连接池关闭");
      }
      assert.fail(`意外的回收 SQL: ${text}`);
    }
    return run(query);
  });
  const idle = async () => 0;
  const stop = startFindingFeatureWorker({ db, idleDelayMs: 10,
    processFeatureBatch: idle, processCandidateBatch: idle, processStrongRelationBatch: idle });
  t.after(stop);
  const step = async () => {
    t.mock.timers.tick(10);
    await new Promise<void>(resolve => setImmediate(resolve));
  };
  await step();
  state.phase = "active";
  state.generation = "other";
  await step();
  state.generation = "";
  await step();
  const checks = ["SET LOCAL statement_timeout = '3000ms'", "SET LOCAL lock_timeout = '100ms'", "维护身份"];
  assert.deepEqual(transactions, [checks, checks, [...checks, "旧代探测"]]);
  await step();
  assert.equal(transactions.length, 3);
  assert.equal(warnings.mock.callCount(), 0);
});

test("loadCandidateSourcesBatch 保持与单条 loadCandidateSource 一致的 15 列 input_digest 并强制证据预算上限", async () => {
  const project = "77600000-0000-4000-8000-000000000001";
  const findingId = "77600000-0000-4000-8000-000000000101";
  const featureSource: FindingFeatureSource = {
    id: findingId,
    project_id: project,
    job_id: "77600000-0000-4000-8000-000000000201",
    canvas_id: "77600000-0000-4000-8000-000000000301",
    artifact_id: null,
    artifact_revision: null,
    title: "SQL injection in login",
    location: "src/login.ts:10",
    summary: "unsanitized query",
    profile: "security.vulnerability",
    category: "injection",
    source_digest: `v1:${"a".repeat(64)}`,
    updated_at: "2026-12-24T00:00:00.000000Z",
    evidence_refs_json: ["fact-1"],
    artifact_evidence: { artifact_status: null, artifact_updated_at: null, evidence: [] },
  };
  const okTx = (() => Promise.resolve([{
    ...featureSource,
    decl_title: featureSource.title,
    decl_location: featureSource.location,
    decl_summary: featureSource.summary,
    declaration_stamp: "b".repeat(64),
    text_truncated: false,
  }])) as never;
  const loaded = await loadCandidateSourcesBatch(okTx, [findingId], project);
  assert.equal(loaded.get(findingId)?.input_digest, sourceInputDigest(featureSource));

  const overBudgetTx = (() => Promise.resolve([{
    ...featureSource,
    artifact_evidence: { artifact_status: "submitted", artifact_updated_at: null, evidence: Array.from({ length: 129 }, (_, idx) => ({ ordinal: idx + 1 })) },
    decl_title: featureSource.title,
    decl_location: featureSource.location,
    decl_summary: featureSource.summary,
    declaration_stamp: "b".repeat(64),
    text_truncated: false,
  }])) as never;
  await assert.rejects(
    loadCandidateSourcesBatch(overBudgetTx, [findingId], project),
    /CANDIDATE_EVIDENCE_BUDGET_EXCEEDED/,
  );
});
