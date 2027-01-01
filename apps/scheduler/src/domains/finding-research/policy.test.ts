import assert from "node:assert/strict";
import test from "node:test";
import {
  extractUpstreamAnchors,
  hasConflictingUpstreamAnchors,
  matchUpstreamAnchors,
  stripLocationDecorations,
} from "./anchors.js";
import {
  FINDING_RESEARCH_ANCHOR_MATCH_SCORE,
  FINDING_RESEARCH_MERGE_THRESHOLD,
  FINDING_RESEARCH_PROMPT_REVISION,
  FINDING_RESEARCH_SUMMARY_LEAD_CHARS,
  FindingResearchJudgeError,
  ResearchAnchorIndex,
  clusterCandidates,
  heuristicCompare,
  locationParts,
  matchFindingAgainstCanonicals,
  rankCanonicalSet,
  reclusterAllCandidates,
  researchTokens,
  runResearchPipeline,
  semanticSimilarity,
  type ResearchCandidate,
} from "./policy.js";
import {
  buildReclusterPlan,
  reclusterProjectFindings,
  type ExistingResearchRow,
  type ReclusterDatabase,
  type ReclusterFindingRecord,
} from "./recluster.js";
import { parseReclusterCliArgs, ReclusterCliInputError } from "./recluster-cli.js";
import {
  filterAndRankProjectFindings,
  selectDuplicateCandidatesForFinding,
  type ProjectFindingLookupRecord,
} from "./lookup.js";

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

test("#1725 上游 Bug 号与 fix commit 硬锚点在不同措辞、不同 location 写法下稳定合并", () => {
  assert.equal(FINDING_RESEARCH_PROMPT_REVISION, "finding-research-v2");
  const longPaddingA = "第一轮调用栈跟踪与内存布局排查记录：".repeat(65);
  const longPaddingB = "第二轮从不同入口逆向分析并构造复现细节：".repeat(65);

  const round1 = finding({
    id: "cr-1",
    title: "Blink DOM 节点销毁期间触发释放后使用（crbug.com/40068234）",
    location: "chromium/src@9f8e7d6c5b4a:third_party/blink/renderer/core/dom/node.cc:120",
    summary: `根因与上游修复提交 fixed in commit a1b2c3d4e5f67890 对应。${longPaddingA}`,
    category: null,
    severity: "medium",
    createdAt: "2026-12-01T00:00:00.000Z",
  });
  const round2 = finding({
    id: "cr-2",
    title: "渲染进程元素生命周期异常导致悬空指针访问",
    location: "third_party/blink/renderer/core/dom/node.cc:120 (M159 9f8e7d6c5b4a)",
    summary: `已核对为上游 Bug #40068234 同源缺陷（修复提交 a1b2c3d4e5f6）。${longPaddingB}`,
    category: null,
    severity: "high",
    createdAt: "2026-12-02T00:00:00.000Z",
  });

  const loc1 = locationParts(round1.location);
  const loc2 = locationParts(round2.location);
  assert.equal(loc1.exact, loc2.exact, "带仓库前缀与 (M159 commit) 后缀的同一位置必须归一化一致");
  assert.equal(loc1.file, loc2.file);

  const anchors1 = extractUpstreamAnchors(round1.title, round1.summary);
  const anchors2 = extractUpstreamAnchors(round2.title, round2.summary);
  const matched = matchUpstreamAnchors(anchors1, anchors2);
  assert.ok(matched.includes("bug:40068234"), `应命中共享 bug 锚点，实得=${matched.join(",")}`);
  assert.ok(matched.includes("fix_commit:a1b2c3d4e5f6"), `短/长 fix commit SHA 应前缀匹配，实得=${matched.join(",")}`);

  const decision = heuristicCompare(round2, [round1]);
  assert.equal(decision.matchAnchorId, "cr-1");
  assert.match(decision.reason, /shared upstream anchor/);
  assert.ok(semanticSimilarity(round1, round2) >= FINDING_RESEARCH_MERGE_THRESHOLD);

  const clustered = clusterCandidates([round2], [round1]);
  assert.equal(clustered.assignments[0]?.canonicalFindingId, "cr-1");
  assert.equal(clustered.assignments[0]?.isCanonical, false);
});

test("#1725 无 Bug 号但长摘要（1500+ 字）稀释场景下，标题重合与规范化 location 仍能合并", () => {
  const verboseA = "第一轮详细反汇编与符号追踪细节说明：".repeat(90);
  const verboseB = "第二轮源码逐行审阅与边界条件核查记录：".repeat(90);

  const a = finding({
    id: "long-1",
    title: "V8 TurboFan 数组越界优化检查被绕过",
    location: "chromium/src@deadbeef1234:v8/src/compiler/simplified-lowering.cc:884",
    summary: `边界检查消除阶段忽略了负零索引导致数组越界读写。${verboseA}`,
    category: null,
  });
  const b = finding({
    id: "long-2",
    title: "V8 TurboFan 数组越界优化检查绕过漏洞",
    location: "v8/src/compiler/simplified-lowering.cc:884 (M159 deadbeef1234)",
    summary: `简化降级阶段对负零索引处理缺失引发越界访问。${verboseB}`,
    category: null,
  });

  const score = semanticSimilarity(a, b);
  assert.ok(score >= FINDING_RESEARCH_MERGE_THRESHOLD, `长摘要不得把同漏洞稀释到阈值以下，实测=${score.toFixed(4)}`);
  assert.equal(heuristicCompare(b, [a]).matchAnchorId, "long-1");
});

test("#1725 负向回归：基线 commit、参考/对比语境、不同 Bug 号、CWE/短号均不得误合并", () => {
  // 1. 同一受检基线 commit（location 前缀/后缀与正文基线声明）绝不当作修复锚点
  const baseA = finding({
    id: "base-a",
    title: "GPU 命令缓冲区缺少纹理尺寸上限校验",
    location: "chromium/src@9f8e7d6c5b4a:gpu/command_buffer/service/texture.cc:112",
    summary: "基线 commit 9f8e7d6c5b4a 上纹理宽度未校验导致整数乘法溢出。",
    category: null,
  });
  const baseB = finding({
    id: "base-b",
    title: "音频解码器采样率转换出现空指针解引用",
    location: "media/audio/decoder.cc:45 (M159 9f8e7d6c5b4a)",
    summary: "受检版本 9f8e7d6c5b4a 采样率设为 0 时解码上下文为空。",
    category: null,
  });
  assert.deepEqual(extractUpstreamAnchors(baseA.title, baseA.summary), []);
  assert.deepEqual(extractUpstreamAnchors(baseB.title, baseB.summary), []);
  assert.equal(heuristicCompare(baseB, [baseA]).matchAnchorId, null);

  // 2. 对比/参考语境（前置「不同于/参考/unrelated to」与后置中文「与 crbug N 无关」）不得抽成主锚点
  const primary = finding({
    id: "ref-primary",
    title: "IndexedDB 事务关闭后回调触发 UAF（crbug.com/41492345）",
    location: "content/browser/indexed_db/transaction.cc:90",
    summary: "对应上游 Bug 41492345，事务析构未取消异步回调。",
    category: "memory",
  });
  const unrelatedRef1 = finding({
    id: "ref-unrelated-1",
    title: "ServiceWorker 缓存键解析越界读取",
    location: "content/browser/service_worker/cache.cc:210",
    summary: "不同于 crbug.com/41492345，本缺陷源自缓存键头部长度截断；另见 CVE-2026-99999 参考实现。",
    category: "memory",
  });
  const unrelatedRef2 = finding({
    id: "ref-unrelated-2",
    title: "存储配额统计逻辑出现除零崩溃",
    location: "storage/browser/quota/manager.cc:77",
    summary: "与 crbug 41492345 无关，此处在空配额分母计算时崩溃。",
    category: "memory",
  });
  assert.deepEqual(extractUpstreamAnchors(unrelatedRef1.title, unrelatedRef1.summary), []);
  assert.deepEqual(extractUpstreamAnchors(unrelatedRef2.title, unrelatedRef2.summary), []);
  assert.equal(heuristicCompare(unrelatedRef1, [primary]).matchAnchorId, null);
  assert.equal(heuristicCompare(unrelatedRef2, [primary]).matchAnchorId, null);

  // 3. 明确指向不同上游 Bug 号的两条记录，即使同文件且措辞相近也不得误合并
  const bugA = finding({
    id: "diff-bug-a",
    title: "PDF 字体解析器缓冲区越界读取（crbug 40011111）",
    location: "third_party/pdfium/core/fpdfapi/font/parser.cpp:120",
    summary: "字形表偏移未检查边界导致越界读取，上游 Bug 40011111。",
    category: "memory",
  });
  const bugB = finding({
    id: "diff-bug-b",
    title: "PDF 字体解析器缓冲区越界读取（crbug 40022222）",
    location: "third_party/pdfium/core/fpdfapi/font/parser.cpp:120",
    summary: "字形表偏移未检查边界导致越界读取，上游 Bug 40022222。",
    category: "memory",
  });
  assert.equal(
    hasConflictingUpstreamAnchors(
      extractUpstreamAnchors(bugA.title, bugA.summary),
      extractUpstreamAnchors(bugB.title, bugB.summary),
    ),
    true,
  );
  assert.equal(semanticSimilarity(bugA, bugB), 0);
  assert.equal(heuristicCompare(bugB, [bugA]).matchAnchorId, null);

  // 4. CWE 编号与短数字（M159 / issue #2）不得误抽成上游 Bug 锚点
  const cweOnly = finding({
    id: "cwe-1",
    title: "CWE-416 堆内存释放后使用（M159 issue #2）",
    location: "net/http/stream.cc:42",
    summary: "符合 CWE-416 模式，见第 2 轮测试。",
    category: "memory",
  });
  assert.deepEqual(extractUpstreamAnchors(cweOnly.title, cweOnly.summary), []);

  // 5. stripLocationDecorations 覆盖 #L 行号、反斜杠、多层括号与 ./ 前缀
  assert.deepEqual(
    stripLocationDecorations("./src\\blink\\node.cc#L120-L135 (M159 abc1234)"),
    { exactRaw: "src/blink/node.cc:120-135", fileRaw: "src/blink/node.cc" },
  );
});

test("#1725 121 条合成样本（14 组同源重复：2 组 3 条 + 12 组 2 条 + 91 条独立）dry-run 重聚类精准判重、暴露冲突且幂等", () => {
  const projectId = "00000000-0000-4000-8000-000000000121";
  const records: ReclusterFindingRecord[] = [];
  const existing: ExistingResearchRow[] = [];
  let seq = 0;
  const pushRecord = (input: Partial<ReclusterFindingRecord> & { title: string; location: string; summary: string }) => {
    seq += 1;
    const id = `00000000-0000-4000-8000-${String(seq).padStart(12, "0")}`;
    const canvasId = `00000000-0000-4000-8100-${String((seq % 6) + 1).padStart(12, "0")}`;
    records.push({
      id,
      canvasId,
      title: input.title,
      location: input.location,
      summary: input.summary,
      category: input.category ?? null,
      profile: "security.vulnerability",
      severity: input.severity ?? "medium",
      verifyStatus: input.verifyStatus ?? "pending",
      disposition: input.disposition ?? "open",
      duplicateOf: input.duplicateOf ?? null,
      evidenceRefs: ["fact-1"],
      createdAt: new Date(Date.UTC(2026, 11, 1, 0, seq, 0)).toISOString(),
    });
    // 模拟旧 v1 算法产物：全部 121 条各自 canonical（is_canonical = true）
    existing.push({
      findingId: id,
      dedupeClusterId: `old-cluster-${seq}`,
      canonicalFindingId: id,
      isCanonical: true,
      dedupeReason: "no semantic anchor above 0.42; grow canonical set",
    });
  };

  // 2 组各 3 条 + 12 组各 2 条 = 30 条（每组共享同一上游 Bug 号，不同措辞/不同 location 格式/长摘要）
  const groupSizes = [3, 3, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2];
  for (let g = 0; g < groupSizes.length; g += 1) {
    const bugId = 41000000 + g * 137;
    const size = groupSizes[g]!;
    for (let m = 0; m < size; m += 1) {
      const loc = m === 0
        ? `chromium/src@9f8e7d6c5b4a:components/mod_${g}/handler_${g}.cc:${100 + g}`
        : m === 1
          ? `components/mod_${g}/handler_${g}.cc:${100 + g} (M159 9f8e7d6c5b4a)`
          : `components/mod_${g}/helper_${g}.cc:${200 + g}`;
      const tag = m === 0 ? `crbug.com/${bugId}` : m === 1 ? `上游 Bug #${bugId}` : `b/${bugId}`;
      const pad = `第 ${m + 1} 轮独立审计上下文噪声段落 ${g}-${m}：`.repeat(60);
      // 第 0 组模拟正文描述的冲突口径：medium/confirmed vs high/rejected_fp
      const isConflictGroup = g === 0;
      pushRecord({
        title: `模块 ${g} 轮次 ${m + 1} 缺陷报告（${tag}）`,
        location: loc,
        summary: `轮次 ${m + 1} 确认对应 ${tag}，${pad}`,
        severity: isConflictGroup && m === 1 ? "high" : "medium",
        verifyStatus: isConflictGroup ? (m === 0 ? "confirmed" : m === 1 ? "refuted" : "pending") : "pending",
        disposition: isConflictGroup && m === 1 ? "rejected_fp" : "open",
      });
    }
  }

  // 91 条独立唯一 finding（各自不同模块、不同文件、不同独立上游 Bug 号）
  for (let u = 0; u < 91; u += 1) {
    const uniqueBug = 42000000 + u * 97;
    pushRecord({
      title: `独立模块 unique_subsys_${u} 缺陷 ${u}（crbug ${uniqueBug}）`,
      location: `services/unique_${u}/file_${u}.cc:${10 + u}`,
      summary: `独立漏洞 ${u} 仅影响子系统 unique_subsys_${u}，对应上游 Bug ${uniqueBug}。`,
    });
  }

  assert.equal(records.length, 121);
  const firstRun = buildReclusterPlan({ projectId, records, existing, dryRun: true });
  assert.equal(firstRun.report.status, "succeeded");
  assert.equal(firstRun.report.dry_run, true);
  assert.equal(firstRun.report.summary.total_findings, 121);
  assert.equal(firstRun.report.summary.duplicate_cluster_count, 14, "全部 14 组同源重复簇均应被检出");
  assert.equal(firstRun.report.summary.conflict_cluster_count, 1);
  assert.equal(firstRun.report.summary.opposing_verdict_cluster_count, 1);
  assert.equal(firstRun.report.summary.skipped_opposing_verdict_cluster_count, 1);
  assert.equal(firstRun.report.summary.skipped_opposing_verdict_finding_count, 3, "第 0 组含相反结论的 3 条记录必须在 apply 中跳过改写");
  assert.equal(firstRun.report.skipped_finding_ids.length, 3);
  assert.equal(firstRun.report.summary.canonical_count, 107, "13 组无相反结论重复收敛 14 条，冲突组 3 条保持各自原归属，生效 canonical 为 107");
  assert.equal(firstRun.report.summary.duplicate_count, 14);
  assert.equal(firstRun.report.summary.cluster_count, 107);
  assert.equal(firstRun.report.summary.changed_count, 14, "仅 13 组无相反结论重复簇的 14 条进入变更集");
  assert.ok(
    firstRun.report.changes.every((item) => !firstRun.report.skipped_finding_ids.includes(item.finding_id)),
    "相反结论冲突簇成员不得进入 changes",
  );

  const conflict = firstRun.report.conflicts[0]!;
  assert.deepEqual(conflict.conflict_dimensions.sort(), ["disposition", "severity", "verify_status"]);
  assert.equal(conflict.has_opposing_verdict, true);
  assert.equal(conflict.apply_blocked, true);
  // 原始成员的相反结论全部保留在冲突视图中，未被静默覆盖
  assert.ok(conflict.members.some((m) => m.verify_status === "confirmed" && m.severity === "medium"));
  assert.ok(conflict.members.some((m) => m.verify_status === "refuted" && m.disposition === "rejected_fp" && m.severity === "high"));

  // 幂等性验证：模拟仅对非跳过成员落库后的状态再跑一次，归组完全一致且 changed_count = 0
  const skippedSet = new Set(firstRun.skippedFindingIds);
  const existingById = new Map(existing.map((row) => [row.findingId, row]));
  const afterFirstExisting = firstRun.computed.assignments.map((a) => {
    if (skippedSet.has(a.findingId)) {
      return existingById.get(a.findingId)!;
    }
    return {
      findingId: a.findingId,
      dedupeClusterId: a.clusterId,
      canonicalFindingId: a.canonicalFindingId,
      isCanonical: a.isCanonical,
      dedupeReason: a.dedupeReason,
    };
  });
  const secondRun = buildReclusterPlan({ projectId, records, existing: afterFirstExisting, dryRun: true });
  assert.equal(secondRun.report.summary.changed_count, 0, "连续重聚类必须 100% 幂等");
  assert.equal(secondRun.report.summary.canonical_count, 107);
  assert.equal(secondRun.report.summary.skipped_opposing_verdict_finding_count, 3);
  assert.deepEqual(
    secondRun.computed.assignments.map((a) => [a.findingId, a.canonicalFindingId, a.isCanonical]),
    firstRun.computed.assignments.map((a) => [a.findingId, a.canonicalFindingId, a.isCanonical]),
  );
  assert.equal(reclusterAllCandidates(records).anchors.length, 105);
});

test("#1725 apply 重聚类跳过 confirmed / rejected_fp 相反结论冲突对并保留各自独立归属", async () => {
  const projectId = "00000000-0000-4000-8000-000000000725";
  const canvas1 = "00000000-0000-4000-8100-000000000001";
  const canvas2 = "00000000-0000-4000-8100-000000000002";
  const fConfirmed = "00000000-0000-4000-8000-000000000c01";
  const fRejectedFp = "00000000-0000-4000-8000-000000000c02";
  const fClean1 = "00000000-0000-4000-8000-000000000c03";
  const fClean2 = "00000000-0000-4000-8000-000000000c04";

  const findingRows = [
    {
      id: fConfirmed,
      canvas_id: canvas1,
      title: "V8 JIT 边界检查消除失误（crbug.com/40077777）",
      location: "chromium/src@9f8e7d6c5b4a:v8/src/compiler/simplified-lowering.cc:1200",
      summary: "对应上游 Bug 40077777，已复现触发越界读写。",
      category: "memory",
      profile: "security.vulnerability",
      severity: "high",
      verify_status: "confirmed",
      disposition: "open",
      duplicate_of: null,
      evidence_refs_json: ["fact-1"],
      created_at: "2026-12-01T00:00:00.000Z",
    },
    {
      id: fRejectedFp,
      canvas_id: canvas2,
      title: "编译器范围分析异常告警（上游 Bug #40077777）",
      location: "v8/src/compiler/simplified-lowering.cc:1200 (M159 9f8e7d6c5b4a)",
      summary: "对应 crbug 40077777，但人工复核标记为误报。",
      category: "memory",
      profile: "security.vulnerability",
      severity: "medium",
      verify_status: "pending",
      disposition: "rejected_fp",
      duplicate_of: null,
      evidence_refs_json: ["fact-2"],
      created_at: "2026-12-02T00:00:00.000Z",
    },
    {
      id: fClean1,
      canvas_id: canvas1,
      title: "Blink 音频缓冲区释放后使用（crbug.com/40088888）",
      location: "chromium/src@9f8e7d6c5b4a:third_party/blink/renderer/modules/webaudio/audio_node.cc:88",
      summary: "对应上游 Bug 40088888。",
      category: "memory",
      profile: "security.vulnerability",
      severity: "medium",
      verify_status: "pending",
      disposition: "open",
      duplicate_of: null,
      evidence_refs_json: ["fact-3"],
      created_at: "2026-12-03T00:00:00.000Z",
    },
    {
      id: fClean2,
      canvas_id: canvas2,
      title: "WebAudio 节点悬空指针（上游 Bug #40088888）",
      location: "third_party/blink/renderer/modules/webaudio/audio_node.cc:88 (M159 9f8e7d6c5b4a)",
      summary: "确认对应 crbug 40088888。",
      category: "memory",
      profile: "security.vulnerability",
      severity: "medium",
      verify_status: "pending",
      disposition: "open",
      duplicate_of: null,
      evidence_refs_json: ["fact-4"],
      created_at: "2026-12-04T00:00:00.000Z",
    },
  ];
  const existingResearchRows = [
    { finding_id: fConfirmed, dedupe_cluster_id: "cl-1", canonical_finding_id: fConfirmed, is_canonical: true, dedupe_reason: "legacy" },
    { finding_id: fRejectedFp, dedupe_cluster_id: "cl-2", canonical_finding_id: fRejectedFp, is_canonical: true, dedupe_reason: "legacy" },
    { finding_id: fClean1, dedupe_cluster_id: "cl-3", canonical_finding_id: fClean1, is_canonical: true, dedupe_reason: "legacy" },
    { finding_id: fClean2, dedupe_cluster_id: "cl-4", canonical_finding_id: fClean2, is_canonical: true, dedupe_reason: "legacy" },
  ];

  const writtenResearchRows: Array<Record<string, unknown>> = [];
  const updatedPriorityFindingIds: string[] = [];
  let recordedRunResult: Record<string, unknown> | null = null;

  const fakeTx = Object.assign(
    (strings: TemplateStringsArray | Record<string, unknown>, ...values: unknown[]) => {
      if (!Array.isArray(strings)) {
        return { __helperPayload: strings };
      }
      const query = strings.join("?");
      if (query.includes("FROM findings f")) return Promise.resolve(findingRows);
      if (query.includes("FROM finding_research") && query.includes("SELECT finding_id")) return Promise.resolve(existingResearchRows);
      if (query.includes("SELECT id FROM finding_dedupe_clusters")) {
        const canonicalId = String(values[1] ?? "");
        if (canonicalId === fClean1) return Promise.resolve([{ id: "cl-3" }]);
        return Promise.resolve([]);
      }
      if (query.includes("INSERT INTO finding_research ")) {
        const payload = (values[0] as { __helperPayload?: Record<string, unknown> })?.__helperPayload;
        if (payload) writtenResearchRows.push(payload);
        return Promise.resolve([]);
      }
      if (query.includes("UPDATE finding_research SET")) {
        const findingId = String(values[5] ?? "");
        if (findingId) updatedPriorityFindingIds.push(findingId);
        return Promise.resolve([]);
      }
      if (query.includes("UPDATE finding_research_runs SET")) {
        recordedRunResult = (values[0] as { __jsonPayload?: Record<string, unknown> })?.__jsonPayload ?? null;
        return Promise.resolve([]);
      }
      return Promise.resolve([]);
    },
    { json: (value: unknown) => ({ __jsonPayload: value }) },
  ) as unknown as ReclusterDatabase;

  const report = await reclusterProjectFindings(fakeTx, { projectId, dryRun: false });
  assert.equal(report.status, "succeeded");
  assert.equal(report.dry_run, false);
  assert.ok(report.run_id);
  assert.equal(report.summary.duplicate_cluster_count, 2);
  assert.equal(report.summary.opposing_verdict_cluster_count, 1);
  assert.equal(report.summary.skipped_opposing_verdict_cluster_count, 1);
  assert.equal(report.summary.skipped_opposing_verdict_finding_count, 2);
  assert.equal(report.summary.canonical_count, 3);
  assert.equal(report.summary.duplicate_count, 1);
  assert.equal(report.summary.changed_count, 1);
  assert.deepEqual(report.skipped_finding_ids, [fConfirmed, fRejectedFp].sort());

  const writtenIds = writtenResearchRows.map((row) => String(row.finding_id));
  assert.ok(!writtenIds.includes(fConfirmed), "confirmed 冲突成员不得被 apply 改写");
  assert.ok(!writtenIds.includes(fRejectedFp), "rejected_fp 冲突成员不得被 apply 折叠");
  assert.deepEqual(writtenIds.sort(), [fClean1, fClean2].sort(), "无相反结论重复对必须正常落库");
  assert.equal(writtenResearchRows.find((row) => row.finding_id === fClean2)?.is_canonical, false);
  assert.equal(writtenResearchRows.find((row) => row.finding_id === fClean2)?.canonical_finding_id, fClean1);
  assert.ok(!updatedPriorityFindingIds.includes(fConfirmed));
  assert.ok(!updatedPriorityFindingIds.includes(fRejectedFp));
  assert.deepEqual(
    ((recordedRunResult as { processed_ids?: string[] } | null)?.processed_ids ?? []).sort(),
    [fClean1, fClean2].sort(),
  );
  assert.deepEqual(
    ((recordedRunResult as { skipped_finding_ids?: string[] } | null)?.skipped_finding_ids ?? []).sort(),
    [fConfirmed, fRejectedFp].sort(),
  );
});

test("#1725 项目级只读查重与 emit_finding 重复候选筛选遵守锚点、摘要最小化与跨画布 referable_ids 隔离", () => {
  const canvasA = "00000000-0000-4000-8000-0000000000a1";
  const canvasB = "00000000-0000-4000-8000-0000000000b2";
  const nodeA = "00000000-0000-4000-8000-000000000aa1";
  const nodeB = "00000000-0000-4000-8000-000000000bb2";

  const histRefuted: ProjectFindingLookupRecord = {
    id: "00000000-0000-4000-8000-000000000f01",
    nodeId: nodeA,
    canvasId: canvasA,
    fingerprint: "fp-hist-1",
    title: "Blink DOM 节点释放后使用（crbug 40068234）",
    location: "chromium/src@9f8e7d6c5b4a:third_party/blink/renderer/core/dom/node.cc:120",
    summary: "敏感详细全文不得原样返回给跨画布查重：上游 Bug 40068234 已被往轮验证排除。",
    category: "memory",
    profile: "security.vulnerability",
    severity: "high",
    verifyStatus: "refuted",
    disposition: "rejected_fp",
    duplicateOf: null,
    evidenceRefs: [],
    createdAt: "2026-12-01T00:00:00.000Z",
    dedupeClusterId: "cluster-1",
    canonicalFindingId: "00000000-0000-4000-8000-000000000f01",
    isCanonical: true,
  };
  const sameCanvasOther: ProjectFindingLookupRecord = {
    id: "00000000-0000-4000-8000-000000000f02",
    nodeId: nodeB,
    canvasId: canvasB,
    fingerprint: "fp-curr-2",
    title: "同画布其他缺陷（crbug 40099999）",
    location: "third_party/blink/renderer/core/dom/node.cc:120",
    summary: "明确对应不同上游 Bug 40099999。",
    category: "memory",
    profile: "security.vulnerability",
    severity: "low",
    verifyStatus: "pending",
    disposition: "open",
    duplicateOf: null,
    evidenceRefs: [],
    createdAt: "2026-12-02T00:00:00.000Z",
    dedupeClusterId: "cluster-2",
    canonicalFindingId: "00000000-0000-4000-8000-000000000f02",
    isCanonical: true,
  };

  // 画布 B 的 Worker 按上游 Bug 号查重：命中画布 A 的 refuted/rejected_fp 记录，排除明确不同 Bug 的同文件记录
  const lookup = filterAndRankProjectFindings([histRefuted, sameCanvasOther], {
    currentCanvasId: canvasB,
    query: "crbug 40068234",
    location: "third_party/blink/renderer/core/dom/node.cc:120 (M159 9f8e7d6c5b4a)",
    limit: 10,
  });
  assert.equal(lookup.items.length, 1);
  assert.equal(lookup.items[0]?.finding_id, histRefuted.id);
  assert.equal(lookup.items[0]?.same_canvas, false);
  assert.equal(lookup.items[0]?.verify_status, "refuted");
  assert.equal(lookup.items[0]?.disposition, "rejected_fp");
  assert.equal("summary" in lookup.items[0]!, false, "只读摘要不得泄出历史全文 summary");
  assert.equal("node_id" in lookup.items[0]!, false, "跨画布记录不得暴露 node_id");
  assert.deepEqual(lookup.referable_ids, [], "跨画布记录绝不得进入当前画布 referable_ids");

  // emit_finding 后重复候选提示：命中同上游 Bug 的跨画布历史记录，排除不同 Bug 号记录
  const newlyEmitted: ProjectFindingLookupRecord = {
    ...histRefuted,
    id: "00000000-0000-4000-8000-000000000f03",
    nodeId: "00000000-0000-4000-8000-000000000bb3",
    canvasId: canvasB,
    fingerprint: "fp-new-3",
    title: "元素析构期悬空指针访问",
    location: "third_party/blink/renderer/core/dom/node.cc:120 (M159 9f8e7d6c5b4a)",
    summary: "对应上游 Bug #40068234。",
    verifyStatus: "pending",
    disposition: "open",
    isCanonical: false,
  };
  const dupHints = selectDuplicateCandidatesForFinding(
    newlyEmitted,
    [histRefuted, sameCanvasOther, newlyEmitted],
    { currentCanvasId: canvasB, limit: 5 },
  );
  assert.equal(dupHints.length, 1);
  assert.equal(dupHints[0]?.finding_id, histRefuted.id);
  assert.ok(dupHints[0]?.match_reasons?.includes("upstream_anchor"));
  assert.ok(dupHints[0]?.matched_anchors?.includes("bug:40068234"));
});

test("#1725 recluster CLI 参数解析默认 dry-run 并拒绝冲突与非法参数", () => {
  const pid = "00000000-0000-4000-8000-000000000121";
  const dry = parseReclusterCliArgs(["--project-id", pid], "postgres://127.0.0.1/test");
  assert.equal(dry.dryRun, true);
  assert.equal(dry.includeSingletons, false);

  const apply = parseReclusterCliArgs(["--project-id", pid, "--apply", "--include-singletons"], "postgres://127.0.0.1/test");
  assert.equal(apply.dryRun, false);
  assert.equal(apply.includeSingletons, true);

  assert.throws(
    () => parseReclusterCliArgs(["--project-id", pid, "--dry-run", "--apply"], "postgres://127.0.0.1/test"),
    (err: unknown) => err instanceof ReclusterCliInputError && err.code === "RECLUSTER_MODE_CONFLICT",
  );
  assert.throws(
    () => parseReclusterCliArgs(["--project-id", "not-uuid"], "postgres://127.0.0.1/test"),
    (err: unknown) => err instanceof ReclusterCliInputError && err.code === "RECLUSTER_INVALID_PROJECT_ID",
  );
  assert.throws(
    () => parseReclusterCliArgs(["--project-id", pid], ""),
    (err: unknown) => err instanceof ReclusterCliInputError && err.code === "RECLUSTER_DATABASE_URL_REQUIRED",
  );
});

/** 原两两全量比较参考实现（无预分词、无倒排索引），用于逐位等价性对照。 */
function legacyPairwiseCompare(
  candidate: ResearchCandidate,
  anchors: readonly ResearchCandidate[],
): { matchAnchorId: string | null; reason: string } {
  const jaccardRef = (left: Set<string>, right: Set<string>): number => {
    if (left.size === 0 && right.size === 0) return 0;
    let inter = 0;
    for (const token of left) if (right.has(token)) inter += 1;
    return inter / (left.size + right.size - inter);
  };
  const leadOf = (summary: string | null | undefined): string => {
    const raw = String(summary ?? "").trim();
    if (!raw) return "";
    return raw.length <= FINDING_RESEARCH_SUMMARY_LEAD_CHARS ? raw : raw.slice(0, FINDING_RESEARCH_SUMMARY_LEAD_CHARS);
  };
  const baseSim = (left: ResearchCandidate, right: ResearchCandidate): number => {
    const leadLeft = leadOf(left.summary);
    const leadRight = leadOf(right.summary);
    const combinedScore = jaccardRef(researchTokens(left.title, leadLeft), researchTokens(right.title, leadRight));
    const titleOnlyScore = jaccardRef(researchTokens(left.title), researchTokens(right.title));
    const leadSummaryScore = jaccardRef(researchTokens(leadLeft), researchTokens(leadRight));
    if (combinedScore === 0 && titleOnlyScore === 0 && leadSummaryScore === 0) return 0;
    const splitScore = titleOnlyScore > 0 ? 0.75 * titleOnlyScore + 0.25 * leadSummaryScore : 0.6 * leadSummaryScore;
    const textScore = Math.max(combinedScore, splitScore);
    const leftLoc = locationParts(left.location);
    const rightLoc = locationParts(right.location);
    const locationScore = leftLoc.exact && leftLoc.exact === rightLoc.exact
      ? 1
      : leftLoc.file && leftLoc.file === rightLoc.file ? 0.5 : 0;
    const categoryScore = left.category && right.category ? (left.category === right.category ? 1 : 0) : 0.5;
    return 0.55 * textScore + 0.3 * locationScore + 0.15 * categoryScore;
  };

  const candidateAnchors = extractUpstreamAnchors(candidate.title, candidate.summary);
  let bestAnchorHit: { id: string; score: number; matched: string[] } | null = null;
  let bestSemantic: { id: string; score: number } | null = null;
  for (const anchor of anchors) {
    const anchorRefs = extractUpstreamAnchors(anchor.title, anchor.summary);
    const shared = matchUpstreamAnchors(candidateAnchors, anchorRefs);
    if (shared.length > 0) {
      const score = Math.max(baseSim(candidate, anchor), FINDING_RESEARCH_ANCHOR_MATCH_SCORE);
      if (!bestAnchorHit || shared.length > bestAnchorHit.matched.length || (shared.length === bestAnchorHit.matched.length && score > bestAnchorHit.score)) {
        bestAnchorHit = { id: anchor.id, score, matched: shared };
      }
      continue;
    }
    if (hasConflictingUpstreamAnchors(candidateAnchors, anchorRefs)) continue;
    const score = baseSim(candidate, anchor);
    if (!bestSemantic || score > bestSemantic.score) {
      bestSemantic = { id: anchor.id, score };
    }
  }
  if (bestAnchorHit) {
    return {
      matchAnchorId: bestAnchorHit.id,
      reason: `shared upstream anchor ${bestAnchorHit.matched.join(", ")} with ${bestAnchorHit.id} (score ${bestAnchorHit.score.toFixed(2)}); keep source finding`,
    };
  }
  if (!bestSemantic || bestSemantic.score < FINDING_RESEARCH_MERGE_THRESHOLD) {
    return {
      matchAnchorId: null,
      reason: `no semantic anchor above ${FINDING_RESEARCH_MERGE_THRESHOLD}; grow canonical set`,
    };
  }
  return {
    matchAnchorId: bestSemantic.id,
    reason: `same root cause as ${bestSemantic.id} (score ${bestSemantic.score.toFixed(2)}); keep source finding`,
  };
}

test("600 条多样样本下双倒排索引聚类与增量匹配与原两两全量比较 exactDiffs === 0 且显著加速", () => {
  const categories = ["memory", "injection", "xss", "auth", "rce", "ssrf", null] as const;
  const subsys = [
    "blink", "v8", "dawn", "pdfium", "skia", "net", "storage", "media", "gpu", "mojo",
    "indexeddb", "service_worker", "payments", "webgpu", "webrtc", "audio", "crypto", "sandbox",
  ];
  const corpus: ResearchCandidate[] = [];
  const total = 600;
  for (let i = 0; i < total; i += 1) {
    const mod = subsys[i % subsys.length]!;
    const bucket = Math.floor(i / 3);
    const variant = i % 3;
    const createdAt = new Date(Date.UTC(2026, 11, 1, 0, Math.floor(i / 60), i % 60)).toISOString();
    if (i < 60 && variant > 0) {
      // 上游 Bug + 短/长 fix_commit 前缀共享簇
      const bug = 43000000 + bucket * 17;
      const sha = variant === 1 ? `a1b2c3d${String(bucket).padStart(5, "0")}` : `a1b2c3d${String(bucket).padStart(5, "0")}ff9988`;
      corpus.push(finding({
        id: `f-${String(i).padStart(4, "0")}`,
        title: `异源描述 ${mod} 生命周期异常 变体 ${variant}（crbug.com/${bug}）`,
        location: variant === 1
          ? `chromium/src@9f8e7d6c5b4a:components/${mod}/unit_${bucket}.cc:${100 + bucket}`
          : `components/${mod}/unit_${bucket}.cc:${100 + bucket} (M159 9f8e7d6c5b4a)`,
        summary: `确认同源上游修复提交 fixed in commit ${sha}，${"背景日志噪声：".repeat(35)}`,
        category: categories[bucket % categories.length]!,
        createdAt,
      }));
      continue;
    }
    if (i >= 60 && i < 120 && variant === 2) {
      // 同文件但明确冲突的不同 Bug 号，以及 7 位 SHA 相同前缀但后段不同的非匹配提交
      const conflictBug = 49000000 + i;
      corpus.push(finding({
        id: `f-${String(i).padStart(4, "0")}`,
        title: `子系统 ${mod} 解析器边界检查缺失 编号 ${bucket}（crbug ${conflictBug}）`,
        location: `src/${mod}/parser_${bucket}.cc:${50 + bucket}`,
        summary: `固定边界检查缺陷，修复提交 fixed in commit deadbee${String(i).padStart(5, "0")}，独立路径。`,
        category: categories[bucket % categories.length]!,
        createdAt,
      }));
      continue;
    }
    if (i >= 120 && i < 240 && variant === 1) {
      // 纯文本语义重复（无上游 Bug 锚点，含长摘要与位置装饰差异）
      corpus.push(finding({
        id: `f-${String(i).padStart(4, "0")}`,
        title: `子系统 ${mod} 解析器边界检查缺失 编号 ${bucket} 复测`,
        location: `src/${mod}/parser_${bucket}.cc:${50 + bucket} (M159 abcdef1234)`,
        summary: `边界校验遗漏导致堆越界访问 场景 ${bucket}。${"补充追踪详情：".repeat(30)}`,
        category: categories[bucket % categories.length]!,
        createdAt,
      }));
      continue;
    }
    if (i === 598 || i === 599) {
      // 显式平分场景：两条完全等价但先出现者必须稳定胜出
      corpus.push(finding({
        id: `f-${String(i).padStart(4, "0")}`,
        title: "完全同分平局验证标题 unique_tiebreak_alpha",
        location: "src/tie/case.ts:10",
        summary: "平局场景摘要 unique_tiebreak_beta",
        category: "auth",
        createdAt,
      }));
      continue;
    }
    const uniqueBug = i < 120 ? `（crbug ${43000000 + bucket * 17}）` : "";
    const uniqueCommit = i >= 60 && i < 120 ? ` fixed in commit deadbee${String(bucket).padStart(5, "0")}` : "";
    corpus.push(finding({
      id: `f-${String(i).padStart(4, "0")}`,
      title: `子系统 ${mod} 解析器边界检查缺失 编号 ${bucket} 独有标记_${i}${uniqueBug}`,
      location: `src/${mod}/parser_${bucket}.cc:${50 + bucket}`,
      summary: `边界校验遗漏导致堆越界访问 场景 ${bucket} 轨迹_${i}。${uniqueCommit}`,
      category: categories[bucket % categories.length]!,
      createdAt,
    }));
  }

  const refStart = performance.now();
  const baseline = clusterCandidates(corpus, [], {
    batchLimit: corpus.length,
    judge: { compare: legacyPairwiseCompare },
  });
  const refMs = performance.now() - refStart;

  const optStart = performance.now();
  const optimized = clusterCandidates(corpus, [], { batchLimit: corpus.length });
  const optMs = performance.now() - optStart;

  let exactDiffs = 0;
  assert.equal(optimized.assignments.length, baseline.assignments.length);
  for (let i = 0; i < baseline.assignments.length; i += 1) {
    const a = baseline.assignments[i]!;
    const b = optimized.assignments[i]!;
    if (
      a.findingId !== b.findingId
      || a.clusterId !== b.clusterId
      || a.canonicalFindingId !== b.canonicalFindingId
      || a.isCanonical !== b.isCanonical
      || a.dedupeReason !== b.dedupeReason
    ) {
      exactDiffs += 1;
    }
  }
  assert.equal(exactDiffs, 0, "全量聚类结果必须与旧两两比较逐位完全一致");
  assert.ok(refMs > optMs * 3, `双倒排索引全量聚类应显著快于旧两两比较（ref=${refMs.toFixed(1)}ms, opt=${optMs.toFixed(1)}ms）`);

  // 单条增量匹配对照：复用 ResearchAnchorIndex 对 80 条新候选逐条查重
  const canonicals = optimized.newAnchors;
  const anchorIndex = new ResearchAnchorIndex(canonicals);
  const probes = corpus.slice(0, 80).map((item, idx) => ({
    ...item,
    id: `probe-${idx}`,
  }));

  const incRefStart = performance.now();
  const incBaseline = probes.map((item) =>
    matchFindingAgainstCanonicals(item, canonicals, { judge: { compare: legacyPairwiseCompare } }),
  );
  const incRefMs = performance.now() - incRefStart;

  const incOptStart = performance.now();
  const incOptimized = probes.map((item) =>
    matchFindingAgainstCanonicals(item, canonicals, { index: anchorIndex }),
  );
  const incOptMs = performance.now() - incOptStart;

  let incDiffs = 0;
  for (let i = 0; i < probes.length; i += 1) {
    if (JSON.stringify(incBaseline[i]) !== JSON.stringify(incOptimized[i])) incDiffs += 1;
  }
  assert.equal(incDiffs, 0, "增量单条匹配结果必须与旧全量扫描逐位完全一致");
  assert.ok(incRefMs > incOptMs * 10, `增量倒排查重应大幅快于全量扫描（ref=${incRefMs.toFixed(2)}ms, opt=${incOptMs.toFixed(2)}ms）`);

  // 自定义 judge 命中未知 anchor 仍必须 fail closed 抛出 FindingResearchJudgeError
  assert.throws(
    () => matchFindingAgainstCanonicals(probes[0]!, canonicals, {
      judge: { compare: () => ({ matchAnchorId: "missing-anchor", reason: "bad" }) },
    }),
    FindingResearchJudgeError,
  );
});

test("#2073 同等级的已知问题即使证据更多也排在普通记录之后", () => {
  for (const severity of ["critical", "high", "medium", "low", "info"]) {
    const known = { ...finding({ id: "known", severity }), knownIssue: true, evidenceRefs: Array(8).fill("ref") };
    const fresh = finding({ id: "fresh", severity, evidenceRefs: [] });
    const [first, second] = rankCanonicalSet([known, fresh]);
    assert.equal(first.findingId, "fresh");
    assert.ok(first.score > second.score);
    assert.match(second.reason, /已知问题/);
    assert.equal(known.severity, severity);
  }
});
