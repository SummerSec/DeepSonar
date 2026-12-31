import assert from "node:assert/strict";
import test from "node:test";
import type { TransactionSql } from "postgres";
import {
  RELATION_BATCH_SIZE,
  RELATION_IDLE_REFRESH_SECONDS,
  RELATION_PROJECT_SCAN_SIZE,
  RELATION_PRUNE_BATCH_LIMIT,
  buildNormalizedFindingClusterSignature,
  normalizeComponentPathClusterKey,
  normalizeEndpointClusterKey,
  normalizeWeaknessClassKey,
  processStrongRelationBatch,
  pruneInactiveRelationBatch,
  scanRelationProjects,
} from "./relation-computation.js";
import { STRONG_RELATION_RULE_VERSION } from "./identity.js";
import {
  FEATURE_RESCAN_SECONDS,
  scanFeatureProjects,
} from "./store.js";

interface CapturedQuery {
  text: string;
  values: unknown[];
}

function createTaggedSqlMock(
  handler: (text: string, values: unknown[]) => unknown[] | Promise<unknown[]>,
) {
  const queries: CapturedQuery[] = [];
  const fn = (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.reduce((sql, part, i) => {
      const value = values[i - 1];
      const fragment = value && typeof value === "object" && "__fragment" in value ? value.__fragment : "?";
      return `${sql}${fragment}${part}`;
    }).replace(/\s+/g, " ").trim();
    // 兼容嵌套 SQL 片段（例如 `tx\`id > ${cursor}::uuid\``），直接同步返回占位对象。
    if (!/^(?:SELECT|INSERT|UPDATE|DELETE|SET)\b/i.test(text)) {
      return { __fragment: text, values };
    }
    queries.push({ text, values });
    return Promise.resolve(handler(text, values));
  };
  return { sql: fn as unknown as TransactionSql, queries };
}

test("空闲刷新周期与批处理上限常量符合 7 天止血与 500 行清理契约", () => {
  assert.equal(RELATION_IDLE_REFRESH_SECONDS, 604_800);
  assert.equal(FEATURE_RESCAN_SECONDS, 604_800);
  assert.equal(RELATION_PRUNE_BATCH_LIMIT, 500);
});

test("scanRelationProjects 按同项目 Job 和画布筛选，不因 Artifact 缺失漏算强关系来源", async () => {
  const projectA = "11111111-1111-4111-8111-111111111111";
  const projectB = "22222222-2222-4222-8222-222222222222";
  const { sql: tx, queries } = createTaggedSqlMock((text) => {
    if (text.startsWith("SELECT cursor_id FROM project_finding_relation_scan")) {
      return [{ cursor_id: null }];
    }
    if (text.startsWith("SELECT id FROM projects")) {
      return [{ id: projectA }, { id: projectB }];
    }
    return [];
  });

  const scanned = await scanRelationProjects(tx);
  assert.equal(scanned, 2);

  const wakeUpdates = queries.filter((q) =>
    q.text.startsWith("UPDATE project_finding_relation_work w SET next_run_at = now()"),
  );
  assert.equal(wakeUpdates.length, 2);
  for (const [idx, projectId] of [projectA, projectB].entries()) {
    const update = wakeUpdates[idx]!;
    assert.equal(update.values[0], projectId);
    assert.match(update.text, /w\.status = 'succeeded'/);
    assert.match(update.text, /SELECT count\(\*\) FROM findings f JOIN jobs j .* JOIN canvases c .* WHERE f\.project_id = w\.project_id/);
    assert.doesNotMatch(update.text, /JOIN artifacts/);
    assert.match(
      update.text,
      /IS DISTINCT FROM \(SELECT count\(\*\) FROM project_finding_relation_sources s WHERE s\.project_id = w\.project_id AND s\.generation = w\.active_generation\)/,
    );
  }

  // 不满 RELATION_PROJECT_SCAN_SIZE 时游标重置为 null。
  const cursorUpdate = queries.find((q) => q.text.startsWith("UPDATE project_finding_relation_scan"));
  assert.ok(cursorUpdate);
  assert.equal(cursorUpdate.values[0], null);
});

test("scanRelationProjects 满批扫描时推进游标到最后一个项目 ID", async () => {
  const fullBatch = Array.from({ length: RELATION_PROJECT_SCAN_SIZE }, (_, index) => ({
    id: `10000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
  }));
  const { sql: tx, queries } = createTaggedSqlMock((text) => {
    if (text.startsWith("SELECT cursor_id FROM project_finding_relation_scan")) {
      return [{ cursor_id: null }];
    }
    if (text.startsWith("SELECT id FROM projects")) {
      return fullBatch;
    }
    return [];
  });

  const scanned = await scanRelationProjects(tx);
  assert.equal(scanned, RELATION_PROJECT_SCAN_SIZE);
  const cursorUpdate = queries.find((q) => q.text.startsWith("UPDATE project_finding_relation_scan"));
  assert.ok(cursorUpdate);
  assert.equal(cursorUpdate.values[0], fullBatch.at(-1)?.id);
});

test("scanFeatureProjects 只比较可读取 Artifact 的特征来源与活跃代特征行数", async () => {
  const projectId = "33333333-3333-4333-8333-333333333333";
  const { sql: tx, queries } = createTaggedSqlMock((text) => {
    if (text.startsWith("SELECT cursor_id FROM project_finding_feature_scan")) {
      return [{ cursor_id: null }];
    }
    if (text.startsWith("SELECT id FROM projects")) {
      return [{ id: projectId }];
    }
    return [];
  });

  const scanned = await scanFeatureProjects(tx);
  assert.equal(scanned, 1);

  const wakeUpdate = queries.find((q) =>
    q.text.startsWith("UPDATE project_finding_feature_work w SET next_run_at = now()"),
  );
  assert.ok(wakeUpdate);
  assert.equal(wakeUpdate.values[0], projectId);
  assert.match(wakeUpdate.text, /w\.status = 'succeeded'/);
  assert.match(wakeUpdate.text, /SELECT count\(\*\) FROM findings f JOIN jobs j .* JOIN canvases c .* LEFT JOIN artifacts a /);
  assert.match(wakeUpdate.text, /WHERE \(f\.artifact_id IS NULL OR a\.id IS NOT NULL\) AND f\.project_id = w\.project_id/);
  assert.match(
    wakeUpdate.text,
    /IS DISTINCT FROM \(SELECT count\(\*\) FROM project_finding_features p WHERE p\.project_id = w\.project_id AND p\.generation = w\.active_generation\)/,
  );
});

test("processStrongRelationBatch 一轮完成后按 7 天休眠而非 30 秒空转，未完成批次保持 0 秒续跑", async () => {
  const projectId = "44444444-4444-4444-8444-444444444444";
  const gen1 = "55555555-5555-4555-8555-555555555555";
  const gen2 = "66666666-6666-4666-8666-666666666666";

  async function runScenario(options: {
    initialWorkStatus: "pending" | "succeeded";
    findingCount: number;
  }) {
    let work = {
      project_id: projectId,
      generation: gen1,
      active_generation: options.initialWorkStatus === "succeeded" ? gen1 : null,
      rule_version: STRONG_RELATION_RULE_VERSION,
      cursor_id: null as string | null,
      status: options.initialWorkStatus,
      attempts: 0,
      error_code: null as string | null,
    };
    const findingIds = Array.from({ length: options.findingCount }, (_, idx) => ({
      id: `77777777-7777-4777-8777-${String(idx + 1).padStart(12, "0")}`,
    }));
    const { sql: txFn, queries } = createTaggedSqlMock((text) => {
      if (text.startsWith("SET LOCAL statement_timeout")) return [];
      if (text.startsWith("SELECT phase, generation, runtime_role")) {
        return [{ phase: "active", generation: "", runtime_role: "", target_version: "", current_role: "postgres" }];
      }
      if (text.startsWith("SELECT cursor_id FROM project_finding_relation_scan")) {
        return [];
      }
      if (text.startsWith("SELECT * FROM project_finding_relation_work WHERE status <> 'failed'")) {
        return [work];
      }
      if (text.startsWith("INSERT INTO project_finding_relation_work(project_id, rule_version)")) {
        // 模拟 requestStrongRelationRebuild 换代一次
        work = { ...work, generation: gen2, status: "pending", cursor_id: null };
        return [];
      }
      if (text.startsWith("SELECT * FROM project_finding_relation_work WHERE project_id =")) {
        return [work];
      }
      if (text.startsWith("SELECT id FROM findings WHERE project_id =")) {
        return findingIds;
      }
      if (text.startsWith("SELECT f.id, f.project_id, j.canvas_id")) {
        // loadFindingEnvelope 返回空，跳过关系写入仅测试批处理调度与休眠间隔
        return [];
      }
      return [];
    });

    const txWithSavepoint = Object.assign(txFn, {
      savepoint: async <T>(cb: (sp: TransactionSql) => Promise<T>): Promise<T> => cb(txFn),
    });
    const fakeDb = {
      begin: async <T>(_mode: string, cb: (tx: TransactionSql) => Promise<T>): Promise<T> =>
        cb(txWithSavepoint as unknown as TransactionSql),
    };

    const processed = await processStrongRelationBatch(fakeDb as never, () => true);
    const checkpointUpdate = queries.find((q) =>
      q.text.startsWith("UPDATE project_finding_relation_work SET cursor_id ="),
    );
    return { processed, queries, checkpointUpdate, work };
  }

  // 场景 1：0 条 finding（< RELATION_BATCH_SIZE），立即收口并休眠 7 天（604_800 秒）
  const doneEmpty = await runScenario({ initialWorkStatus: "pending", findingCount: 0 });
  assert.equal(doneEmpty.processed, 0);
  assert.ok(doneEmpty.checkpointUpdate);
  assert.equal(doneEmpty.checkpointUpdate.values[0], null);
  assert.equal(doneEmpty.checkpointUpdate.values[1], "succeeded");
  assert.equal(doneEmpty.checkpointUpdate.values[2], true);
  assert.equal(doneEmpty.checkpointUpdate.values[3], RELATION_IDLE_REFRESH_SECONDS);

  // 场景 2：满批 RELATION_BATCH_SIZE 条 finding，未完成，继续 running 且 next_run_at 偏移 0 秒
  const partialBatch = await runScenario({
    initialWorkStatus: "pending",
    findingCount: RELATION_BATCH_SIZE,
  });
  assert.equal(partialBatch.processed, RELATION_BATCH_SIZE);
  assert.ok(partialBatch.checkpointUpdate);
  assert.equal(partialBatch.checkpointUpdate.values[1], "running");
  assert.equal(partialBatch.checkpointUpdate.values[2], false);
  assert.equal(partialBatch.checkpointUpdate.values[3], 0);

  // 场景 3：已发布项目被唤醒（例如 count drift 或 7 天到期），换代重建一次并重新进入 7 天休眠
  const wokenSucceeded = await runScenario({
    initialWorkStatus: "succeeded",
    findingCount: 2,
  });
  assert.equal(wokenSucceeded.processed, 2);
  assert.equal(wokenSucceeded.work.generation, gen2);
  assert.ok(wokenSucceeded.checkpointUpdate);
  assert.equal(wokenSucceeded.checkpointUpdate.values[1], "succeeded");
  assert.equal(wokenSucceeded.checkpointUpdate.values[3], RELATION_IDLE_REFRESH_SECONDS);
  assert.equal(wokenSucceeded.checkpointUpdate.values[5], gen2);
});

test("pruneInactiveRelationBatch 严格遵守 500 行上限且绝不触碰当前 generation 与 active_generation", async () => {
  const projectId = "88888888-8888-4888-8888-888888888888";
  const currentGen = "99999999-9999-4999-8999-999999999999";
  const activeGen = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

  // 1. 不存在 work 行时直接返回 0 且不执行 DELETE
  {
    const { sql: tx, queries } = createTaggedSqlMock(() => []);
    assert.equal(await pruneInactiveRelationBatch(projectId, tx), 0);
    assert.equal(queries.filter((q) => q.text.startsWith("DELETE")).length, 0);
  }

  // 2. relations 删 120 行时，sources 仅允许再删 380 行，总计 500 行封顶
  {
    const { sql: tx, queries } = createTaggedSqlMock((text) => {
      if (text.startsWith("SELECT generation, active_generation")) {
        return [{ generation: currentGen, active_generation: activeGen }];
      }
      if (text.startsWith("DELETE FROM project_finding_relations")) {
        return Array.from({ length: 120 }, (_, i) => ({ left_id: `rel-${i}` }));
      }
      if (text.startsWith("DELETE FROM project_finding_relation_sources")) {
        return Array.from({ length: 200 }, (_, i) => ({ finding_id: `src-${i}` }));
      }
      return [];
    });
    const removed = await pruneInactiveRelationBatch(projectId, tx);
    assert.equal(removed, 320);

    const lockSelect = queries[0]!;
    assert.match(lockSelect.text, /FROM project_finding_relation_work WHERE project_id = \?::uuid FOR UPDATE/);

    const relDelete = queries.find((q) => q.text.startsWith("DELETE FROM project_finding_relations"))!;
    assert.match(relDelete.text, /generation <> \?::uuid AND generation IS DISTINCT FROM \?::uuid/);
    assert.deepEqual(relDelete.values, [projectId, currentGen, activeGen, 500]);

    const srcDelete = queries.find((q) => q.text.startsWith("DELETE FROM project_finding_relation_sources"))!;
    assert.match(srcDelete.text, /generation <> \?::uuid AND generation IS DISTINCT FROM \?::uuid/);
    assert.deepEqual(srcDelete.values, [projectId, currentGen, activeGen, 380]);
  }

  // 3. relations 已删满 500 行时立即短路，不再删除 sources
  {
    const { sql: tx, queries } = createTaggedSqlMock((text) => {
      if (text.startsWith("SELECT generation, active_generation")) {
        return [{ generation: currentGen, active_generation: null }];
      }
      if (text.startsWith("DELETE FROM project_finding_relations")) {
        return Array.from({ length: 500 }, (_, i) => ({ left_id: `rel-${i}` }));
      }
      return [];
    });
    const removed = await pruneInactiveRelationBatch(projectId, tx);
    assert.equal(removed, 500);
    assert.equal(queries.filter((q) => q.text.startsWith("DELETE FROM project_finding_relation_sources")).length, 0);
    const relDelete = queries.find((q) => q.text.startsWith("DELETE FROM project_finding_relations"))!;
    assert.deepEqual(relDelete.values, [projectId, currentGen, null, 500]);
  }
});

test("领域无关聚类归一化特征函数：端点占位符、组件路径与缺陷类别稳定收敛", () => {
  assert.equal(
    normalizeEndpointClusterKey("HTTPS://Example.Test/api/v1/users/12345/orders/00000000-0000-4000-8000-000000000001?foo=1#bar"),
    "https://example.test/api/v1/users/:num/orders/:id",
  );
  assert.equal(
    normalizeEndpointClusterKey("/items/0123456789abcdef0123456789abcdef/detail/"),
    "/items/:hash/detail",
  );
  assert.equal(normalizeEndpointClusterKey("   "), null);

  assert.equal(normalizeComponentPathClusterKey(".\\apps\\api\\src\\auth.ts:88:12"), "apps/api/src/auth.ts");
  assert.equal(normalizeComponentPathClusterKey("src//parser/frame.c:42"), "src/parser/frame.c");
  assert.equal(normalizeComponentPathClusterKey(""), null);

  assert.equal(normalizeWeaknessClassKey("CWE-089"), "cwe-89");
  assert.equal(normalizeWeaknessClassKey("cwe 89"), "cwe-89");
  assert.equal(normalizeWeaknessClassKey("A01:2021 Broken Access"), "a01:2021-broken-access");

  const sigA = buildNormalizedFindingClusterSignature({
    endpoint: "/api/orders/1001/receipt",
    location: "./services/order.go:54",
    weakness: "CWE-0639",
    rootCause: "missing  owner check",
  });
  const sigB = buildNormalizedFindingClusterSignature({
    endpoint: "/api/orders/9999/receipt?debug=1",
    location: "services\\order.go:99:3",
    weakness: "cwe 639",
    rootCause: "Missing Owner Check",
  });
  assert.ok(sigA.signature?.startsWith("sha256:"));
  assert.equal(sigA.signature, sigB.signature);

  const empty = buildNormalizedFindingClusterSignature({});
  assert.equal(empty.signature, null);
});
