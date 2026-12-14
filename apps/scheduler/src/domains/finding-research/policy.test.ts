import assert from "node:assert/strict";
import test from "node:test";
import {
  FINDING_RESEARCH_MERGE_THRESHOLD,
  FINDING_RESEARCH_PROMPT_REVISION,
  FindingResearchJudgeError,
  clusterCandidates,
  heuristicCompare,
  rankCanonicalSet,
  runResearchPipeline,
  semanticSimilarity,
  type ResearchCandidate,
} from "./policy.js";

function finding(overrides: Partial<ResearchCandidate> = {}): ResearchCandidate {
  return {
    id: overrides.id ?? "f1",
    title: overrides.title ?? "SQL injection in login handler",
    location: overrides.location ?? "src/auth/login.ts:42",
    summary: overrides.summary ?? "unsanitized user input reaches a query",
    category: overrides.category ?? "injection",
    profile: overrides.profile ?? "security.vulnerability",
    severity: overrides.severity ?? "high",
    evidenceRefs: overrides.evidenceRefs ?? ["fact-1"],
    createdAt: overrides.createdAt ?? "2026-09-11T00:00:00.000Z",
  };
}

test("same root cause with different wording merges onto the current anchor", () => {
  const anchor = finding();
  const duplicate = finding({
    id: "f2",
    title: "SQLi in the login form",
    summary: "login query concatenates attacker-controlled input",
    createdAt: "2026-09-11T00:01:00.000Z",
  });
  const decision = heuristicCompare(duplicate, [anchor]);
  assert.equal(decision.matchAnchorId, anchor.id);
  const clustered = clusterCandidates([duplicate], [anchor]);
  assert.equal(clustered.assignments[0]?.canonicalFindingId, anchor.id);
  assert.equal(clustered.assignments[0]?.isCanonical, false);
  assert.equal(clustered.newAnchors.length, 0);
  assert.match(clustered.assignments[0]?.dedupeReason ?? "", /keep source finding/);
});

test("distinct findings grow the canonical anchor set", () => {
  const sqlInjection = finding();
  const xss = finding({
    id: "f2",
    title: "Reflected XSS in search results",
    location: "src/search/view.ts:10",
    summary: "search term is rendered without encoding",
    category: "xss",
    severity: "medium",
  });
  assert.ok(semanticSimilarity(sqlInjection, xss) < 0.3);
  const clustered = clusterCandidates([xss], [sqlInjection]);
  assert.equal(clustered.newAnchors[0]?.id, "f2");
  assert.equal(clustered.assignments[0]?.isCanonical, true);
  assert.equal(clustered.assignments[0]?.canonicalFindingId, "f2");
});

test("incremental batch only compares the new candidates against current anchors", () => {
  const seen: string[] = [];
  const anchors = [finding({ id: "anchor-1" }), finding({ id: "anchor-2", title: "XSS", location: "a.ts:1", category: "xss" })];
  const clustered = clusterCandidates(
    [
      finding({ id: "new-1", title: "SQLi in the login form" }),
      finding({ id: "new-2", title: "another sqli", location: "src/auth/login.ts:42" }),
      finding({ id: "new-3", title: "later leftover", location: "other.ts:1" }),
    ],
    anchors,
    {
      batchLimit: 2,
      judge: {
        compare(candidate, currentAnchors) {
          seen.push(`${candidate.id}:${currentAnchors.map((item) => item.id).join(",")}`);
          return { matchAnchorId: "anchor-1", reason: "test merge" };
        },
      },
    },
  );
  assert.deepEqual(clustered.processedIds, ["new-1", "new-2"]);
  assert.deepEqual(clustered.remainingIds, ["new-3"]);
  assert.deepEqual(seen, ["new-1:anchor-1,anchor-2", "new-2:anchor-1,anchor-2"]);
  assert.ok(!seen.some((entry) => entry.includes("new-3")));
});

test("priority ranking is relative and does not encode verify or severity mutation", () => {
  const ranked = rankCanonicalSet([
    finding({ id: "low", title: "info leak", severity: "low", evidenceRefs: [] }),
    finding({ id: "crit", title: "RCE", severity: "critical", evidenceRefs: ["a", "b"] }),
  ]);
  assert.equal(ranked[0]?.findingId, "crit");
  assert.ok((ranked[0]?.score ?? 0) >= (ranked[1]?.score ?? 0));
  for (const row of ranked) {
    assert.match(row.reason, /不改 verify_status\/severity\/报告门禁/);
    assert.equal("verify_status" in row, false);
    assert.equal("severity" in row, false);
  }
});

test("pipeline failure from the judge keeps candidates unassigned", () => {
  assert.throws(
    () =>
      runResearchPipeline(
        [finding({ id: "keep-me" })],
        [],
        {
          judge: {
            compare() {
              throw new FindingResearchJudgeError("model timeout");
            },
          },
        },
      ),
    /model timeout/,
  );
  const isolated = runResearchPipeline(
    [finding({ id: "pending-high", severity: "critical" })],
    [],
  );
  assert.equal(isolated.assignments[0]?.isCanonical, true);
  assert.equal(isolated.promptRevision, FINDING_RESEARCH_PROMPT_REVISION);
  assert.equal("verify_status" in isolated, false);
  assert.equal("severity" in isolated.assignments[0]!, false);
});

/** 旧算法口径：归一化时把所有 CJK 丢掉，其余与现实现相同。 */
function legacyScore(left: ResearchCandidate, right: ResearchCandidate): number {
  const tokens = (...parts: Array<string | null | undefined>) => {
    const set = new Set<string>();
    for (const part of parts) {
      for (const token of String(part ?? "").toLowerCase().replace(/[^a-z0-9.\-_/]+/g, " ").trim().split(/\s+/)) {
        if (token) set.add(token);
      }
    }
    return set;
  };
  const jaccard = (a: Set<string>, b: Set<string>) => {
    if (a.size === 0 && b.size === 0) return 0;
    let inter = 0;
    for (const token of a) if (b.has(token)) inter += 1;
    return inter / (a.size + b.size - inter);
  };
  const titleScore = jaccard(tokens(left.title, left.summary), tokens(right.title, right.summary));
  const categoryScore = left.category === right.category ? 1 : 0;
  // 正例刻意让位置不同：旧算法只剩类别分，不靠位置凑分数。
  return 0.55 * titleScore + 0.15 * categoryScore;
}

test("#1318 合成中文复述：旧算法低于门槛，新算法达到门槛并合并", () => {
  const anchor = finding({
    id: "c1",
    title: "配置解析时长度单位混用导致越界读取",
    summary: "解析按字节长度处理，调用方按元素个数传入",
    location: "src/alpha/config_parse.c:120",
    category: "memory",
  });
  const duplicate = finding({
    id: "c2",
    title: "长度单位混用造成解析越界读取",
    summary: "调用方按元素个数传入，解析却按字节长度处理",
    location: "src/beta/config_parse.c:88",
    category: "memory",
    createdAt: "2026-09-11T00:02:00.000Z",
  });
  const legacy = legacyScore(anchor, duplicate);
  const current = semanticSimilarity(anchor, duplicate);
  assert.ok(legacy < FINDING_RESEARCH_MERGE_THRESHOLD,
    "旧算法必须低于门槛（不靠位置/类别凑分）：" + legacy.toFixed(4));
  assert.ok(current >= FINDING_RESEARCH_MERGE_THRESHOLD,
    "新算法必须达到门槛：" + current.toFixed(4));
  const clustered = clusterCandidates([duplicate], [anchor]);
  assert.equal(clustered.assignments[0]?.canonicalFindingId, anchor.id, "中文复述应合并到同一 canonical");
  assert.equal(clustered.assignments[0]?.isCanonical, false);
});

test("#1318 同模块同类、措辞接近但确实是两条问题时不误合并", () => {
  const readOverflow = finding({
    id: "c1",
    title: "长度单位混用导致堆读取越界",
    summary: "解析按字节长度处理，调用方按元素个数传入",
    location: "src/alpha/config_parse.c:120",
    category: "memory",
  });
  const writeOverflow = finding({
    id: "c3",
    title: "长度字段未做上限校验导致堆写入越界",
    summary: "写入前没有检查字段上限，落盘数据超出缓冲区",
    location: "src/alpha/config_parse.c:240",
    category: "memory",
  });
  assert.ok(semanticSimilarity(readOverflow, writeOverflow) < FINDING_RESEARCH_MERGE_THRESHOLD,
    "同类同文件的另一条问题不得被误归并");
  const clustered = clusterCandidates([writeOverflow], [readOverflow]);
  assert.equal(clustered.assignments[0]?.isCanonical, true, "两条问题都应是独立记录");
  assert.equal(clustered.newAnchors.length, 1);
});

test("#1318 位置分三档：同行 1、同文件不同行 0.5、不同文件 0", () => {
  // 基准与「同行」那条必须是同一位置，否则比较的是不同文件而不是同行。
  const base = finding({ id: "p1", title: "同一段配置解析逻辑越界读取", summary: "同一处解析代码的长度处理",
    location: "src/alpha/config_parse.c:120", category: "memory" });
  const sameLine = finding({ id: "p2", title: base.title, summary: base.summary, location: "src/alpha/config_parse.c:120", category: "memory" });
  const otherLine = finding({ id: "p3", title: base.title, summary: base.summary, location: "src/alpha/config_parse.c:240", category: "memory" });
  const otherFile = finding({ id: "p4", title: base.title, summary: base.summary, location: "src/beta/config_parse.c:120", category: "memory" });
  const same = semanticSimilarity(base, sameLine);
  const lineOnly = semanticSimilarity(base, otherLine);
  const fileOnly = semanticSimilarity(base, otherFile);
  assert.ok(same > lineOnly, "同行必须高于同文件不同行");
  assert.ok(lineOnly > fileOnly, "同文件不同行必须高于不同文件");
  // 位置权重仍是 0.3（#1318 只加了「文本零交集即不相关」的收窄，未改权重）：
  // 同行用满 1，同文件 0.5，不同文件 0；两档差值恰好 0.15。
  assert.ok(Math.abs((same - lineOnly) - 0.15) < 1e-9, "同行与同文件不同行的差值应为 0.15");
  assert.ok(Math.abs((lineOnly - fileOnly) - 0.15) < 1e-9, "同文件与不同文件的差值应为 0.15");
});

test("#1318 只有同一文件不足以合并：位置与分类不得单独越过阈值", () => {
  const sharedFile = "src/demo/config.ts";
  const refresh = finding({ id: "cjk-refresh", title: "缓存刷新", summary: "", category: "maintenance", location: sharedFile });
  const reportExport = finding({ id: "cjk-report", title: "报表导出", summary: "", category: "maintenance", location: sharedFile });
  const score = semanticSimilarity(refresh, reportExport);
  assert.ok(score < FINDING_RESEARCH_MERGE_THRESHOLD,
    "无共同文本时不得合并；score=" + score.toFixed(4));
  const verdict = heuristicCompare(refresh, [reportExport]);
  assert.equal(verdict.matchAnchorId, null, "两条互不相关的记录不得互相认领为同一根因");
});

test("#1318 同文件且文本相关时仍要合并", () => {
  const anchor = finding({ id: "cjk-anchor", title: "配置解析长度字段未做上限校验",
    summary: "堆写入越界", category: "memory", location: "src/demo/config.ts:120" });
  const peer = finding({ id: "cjk-peer", title: "配置解析长度字段缺少上限校验",
    summary: "导致堆写入越界", category: "memory", location: "src/demo/config.ts:214" });
  const score = semanticSimilarity(anchor, peer);
  assert.ok(score >= FINDING_RESEARCH_MERGE_THRESHOLD,
    "同文件且文本相关必须合并；score=" + score.toFixed(4));
  const verdict = heuristicCompare(peer, [anchor]);
  assert.equal(verdict.matchAnchorId, "cjk-anchor", "同文件且文本相关的记录必须认领同一根因");
});

test("#1609 合成夹具区分历史单成员组、跨任务新候选与相似但不同候选，且常规无新候选重跑不改写历史", () => {
  const histA = finding({
    id: "hist-a",
    title: "SQL injection in login handler",
    location: "src/auth/login.ts:42",
    summary: "login handler concatenates username input into sql query",
    category: "injection",
    severity: "high",
    createdAt: "2026-09-01T00:00:00.000Z",
  });
  const histB = finding({
    id: "hist-b",
    title: "SQL injection in login query",
    location: "src/auth/login.ts:42",
    summary: "login handler concatenates username input directly",
    category: "injection",
    severity: "medium",
    createdAt: "2026-09-02T00:00:00.000Z",
  });
  const newCrossDup = finding({
    id: "new-cross-dup",
    title: "SQL injection in login handler (repeat scan)",
    location: "src/auth/login.ts:42",
    summary: "login handler concatenates username input into sql query",
    category: "injection",
    severity: "high",
    createdAt: "2026-09-12T00:00:00.000Z",
  });
  const newSimilarDiff = finding({
    id: "new-similar-diff",
    title: "Login password reset lacks brute-force rate limit",
    location: "src/auth/login.ts:185",
    summary: "password reset handler allows unlimited attempts without lockout",
    category: "auth",
    severity: "medium",
    createdAt: "2026-09-12T00:01:00.000Z",
  });
  const newSameFileZeroOverlap = finding({
    id: "new-same-file-diff",
    title: "Predictable CSRF nonce in cookie store",
    location: "src/auth/login.ts:42",
    summary: "static seed reused across sessions",
    category: "injection",
    severity: "low",
    createdAt: "2026-09-12T00:02:00.000Z",
  });

  // 证明两个历史单成员组若做全量历史重算会被合并；但增量策略把既有历史单成员组视作锚点而不改写。
  assert.ok(semanticSimilarity(histA, histB) >= FINDING_RESEARCH_MERGE_THRESHOLD,
    "夹具前提：两条历史单成员组彼此相似且高于合并阈值");
  assert.ok(semanticSimilarity(newCrossDup, histA) > semanticSimilarity(newCrossDup, histB),
    "夹具前提：跨任务新重复候选与 histA 匹配度高于 histB");
  assert.ok(semanticSimilarity(newCrossDup, histA) >= FINDING_RESEARCH_MERGE_THRESHOLD);
  const simOverlapA = semanticSimilarity(newSimilarDiff, histA);
  const simOverlapB = semanticSimilarity(newSimilarDiff, histB);
  assert.ok(simOverlapA > 0 && simOverlapA < FINDING_RESEARCH_MERGE_THRESHOLD,
    `相似但不同候选应存在部分词元交集但低于阈值，实测=${simOverlapA.toFixed(4)}`);
  assert.ok(simOverlapB > 0 && simOverlapB < FINDING_RESEARCH_MERGE_THRESHOLD,
    `相似但不同候选应低于 histB 阈值，实测=${simOverlapB.toFixed(4)}`);
  assert.equal(semanticSimilarity(newSameFileZeroOverlap, histA), 0, "同文件同行但无文本交集不得越过阈值");

  // 常规报告重跑在无未聚类候选时只产出相对优先级，绝不产出历史成员改写分配。
  const rerunWithoutNew = runResearchPipeline([], [histA, histB]);
  assert.deepEqual(rerunWithoutNew.assignments, [], "无新候选时不得改写历史单成员组");
  assert.deepEqual(rerunWithoutNew.priorities.map((p) => p.findingId).sort(), ["hist-a", "hist-b"]);

  // 新增跨任务候选与相似但不同候选：只处理新候选，历史单成员组 histA/histB 都不出现在 assignments 中。
  const incremental = runResearchPipeline(
    [newCrossDup, newSimilarDiff, newSameFileZeroOverlap],
    [histA, histB],
  );
  const byId = Object.fromEntries(incremental.assignments.map((a) => [a.findingId, a]));
  assert.equal(byId["hist-a"], undefined, "历史单成员组 hist-a 不得被改写");
  assert.equal(byId["hist-b"], undefined, "历史单成员组 hist-b 不得被改写");
  assert.equal(byId["new-cross-dup"]?.canonicalFindingId, "hist-a");
  assert.equal(byId["new-cross-dup"]?.isCanonical, false);
  assert.equal(byId["new-similar-diff"]?.canonicalFindingId, "new-similar-diff");
  assert.equal(byId["new-similar-diff"]?.isCanonical, true);
  assert.equal(byId["new-same-file-diff"]?.canonicalFindingId, "new-same-file-diff");
  assert.equal(byId["new-same-file-diff"]?.isCanonical, true);
});
