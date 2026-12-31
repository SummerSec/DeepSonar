import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";

type CoreStateColumnSpec = {
  id: string;
  table: string;
  column: string;
  /** 允许直接执行 `UPDATE <table> SET <column> = ...` 的生产模块及单文件写入点数封顶（只允许收缩）。 */
  allowedFiles: Readonly<Record<string, { maxWrites: number; purpose: string }>>;
  /** 严禁出现该列直接 SQL 写入的目录前缀（例如 Research 域不得改写 Verify 状态）。 */
  forbiddenPrefixes?: readonly string[];
};

/**
 * 核心状态表直接 SQL 写入点 ratchet 守卫：
 * 将原本仅覆盖 `jobs.status` 的盘点扩展到 `findings.verify_status`、
 * `job_attempts.status`、`job_attempt_effects.status` 与 `human_requests.status`。
 *
 * 规则：
 * 1. 未登记的生产模块新增直接状态 SQL 写入立刻失败；
 * 2. 已登记模块的写入点数量超过 ratchet 上限立刻失败；
 * 3. 严禁对以上四张核心状态表使用无守卫动态 `SET ${...}`；
 * 4. Research 域严禁直接写入 `findings.verify_status`（AGENTS.md #6）。
 */
const CORE_STATE_WRITE_SPECS: readonly CoreStateColumnSpec[] = [
  {
    id: "findings.verify_status",
    table: "findings",
    column: "verify_status",
    forbiddenPrefixes: [
      "domains/finding-research/",
      "domains/project-finding-research/",
    ],
    allowedFiles: {
      "core.ts": {
        maxWrites: 1,
        purpose: "drainNonGateVerifies 在 withCanvasLock 同事务内将 verifying 回退为 pending",
      },
      "domains/finding-verification/operator-verification.ts": {
        maxWrites: 1,
        purpose: "人工/平台显式关闭未收敛验证时结算为 inconclusive",
      },
      "verify.ts": {
        maxWrites: 5,
        purpose: "Verify 状态机主入口推进 pending / verifying / confirmed / rejected_fp / inconclusive",
      },
    },
  },
  {
    id: "job_attempts.status",
    table: "job_attempts",
    column: "status",
    allowedFiles: {
      "domains/job-attempt/application.ts": {
        maxWrites: 2,
        purpose: "Attempt 权威应用层负责 active -> terminal / interrupted 迁移",
      },
    },
  },
  {
    id: "job_attempt_effects.status",
    table: "job_attempt_effects",
    column: "status",
    allowedFiles: {
      "domains/job-attempt/application.ts": {
        maxWrites: 4,
        purpose: "Attempt 权威应用层负责效果结算、终态收口与中断标 unknown",
      },
      "domains/job-attempt/reconcile-effects-runner.ts": {
        maxWrites: 4,
        purpose: "外部效果对账运行器按真实宿主回执将 effect 结算为 settled",
      },
      "domains/job-attempt/recovery.ts": {
        maxWrites: 1,
        purpose: "完成恢复链路在证据闭环后结算效果",
      },
      "domains/shared-assets/on-demand-delivery.ts": {
        maxWrites: 9,
        purpose: "共享资产按需投递副作用执行器结算 settled / unknown",
      },
      "gateway.ts": {
        maxWrites: 1,
        purpose: "模型网关响应落账时同步结算 gateway_model_request 效果",
      },
      "runtime-process-cleanup.ts": {
        maxWrites: 1,
        purpose: "宿主进程清理确认后结算 agent_run 效果",
      },
      "schema-rebuild-human-fixture.ts": {
        maxWrites: 2,
        purpose: "schema rebuild 兼容性夹具构造历史 effect 状态迁移",
      },
    },
  },
  {
    id: "human_requests.status",
    table: "human_requests",
    column: "status",
    allowedFiles: {
      "domains/canvas/human-messages.ts": {
        maxWrites: 1,
        purpose: "人工回复送达时将 open 的 human_requests 推进为 answered",
      },
      "domains/job-control/rerun.ts": {
        maxWrites: 1,
        purpose: "放弃检查点重跑时将挂起 human_requests 关闭为 closed",
      },
      "schema-rebuild-human-fixture.ts": {
        maxWrites: 2,
        purpose: "schema rebuild 兼容性夹具验证 human_requests 状态持久化",
      },
    },
  },
] as const;

const SOURCE_ROOT = new URL(".", import.meta.url);

function productionSourceFiles(): string[] {
  const files: string[] = [];
  const walk = (directory: URL, relativeDirectory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const relativePath = relativeDirectory ? `${relativeDirectory}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(new URL(`${entry.name}/`, directory), relativePath);
        continue;
      }
      if (entry.isFile() && /\.ts$/i.test(entry.name) && !/\.test\.ts$/i.test(entry.name)) {
        files.push(relativePath);
      }
    }
  };
  walk(SOURCE_ROOT, "");
  return files.sort();
}

function sourceFor(file: string): string {
  return readFileSync(new URL(file, SOURCE_ROOT), "utf8");
}

function skipQuotedString(source: string, start: number, quote: "'" | '"'): number {
  for (let cursor = start + 1; cursor < source.length; cursor += 1) {
    if (source[cursor] === "\\") {
      cursor += 1;
      continue;
    }
    if (source[cursor] === quote) return cursor;
  }
  return source.length;
}

function skipTemplateLiteral(source: string, start: number): number {
  for (let cursor = start + 1; cursor < source.length; cursor += 1) {
    if (source[cursor] === "\\") {
      cursor += 1;
      continue;
    }
    if (source[cursor] === "`") return cursor;
    if (source[cursor] === "$" && source[cursor + 1] === "{") {
      cursor = findInterpolationEnd(source, cursor + 2);
    }
  }
  return source.length;
}

function findInterpolationEnd(source: string, start: number): number {
  let depth = 1;
  for (let cursor = start; cursor < source.length; cursor += 1) {
    const character = source[cursor];
    if (character === "\\") {
      cursor += 1;
      continue;
    }
    if (character === "'" || character === '"') {
      cursor = skipQuotedString(source, cursor, character);
      continue;
    }
    if (character === "`") {
      cursor = skipTemplateLiteral(source, cursor);
      continue;
    }
    if (character === "{") depth += 1;
    else if (character === "}") {
      depth -= 1;
      if (depth === 0) return cursor;
    }
  }
  return source.length;
}

function findSqlSegmentEnd(source: string, start: number): number {
  // 兼容模板字面量以及 `sql.unsafe("UPDATE ...")` 单/双引号执行形态。
  const prefix = source.slice(Math.max(0, start - 32), start);
  const quoteMatch = /(["'])$/.exec(prefix);
  if (quoteMatch) {
    return skipQuotedString(source, start - 1, quoteMatch[1] as "'" | '"');
  }
  for (let cursor = start; cursor < source.length; cursor += 1) {
    const character = source[cursor];
    if (character === "\\") {
      cursor += 1;
      continue;
    }
    if (character === "$" && source[cursor + 1] === "{") {
      cursor = findInterpolationEnd(source, cursor + 2);
      continue;
    }
    if (character === "`") return cursor;
  }
  return source.length;
}

function directColumnUpdateSegments(
  source: string,
  table: string,
  column: string,
): { index: number; text: string; dynamicSet: boolean }[] {
  const tableStartPattern = new RegExp(`\\bUPDATE\\s+(?:(?:[a-z_][a-z0-9_$]*)\\.)?${table}\\b`, "gi");
  const setClausePattern = new RegExp(
    `UPDATE\\s+(?:(?:[a-z_][a-z0-9_$]*)\\.)?${table}(?:\\s+(?:AS\\s+)?[a-z_][a-z0-9_$]*)?\\s+SET(?<set>[\\s\\S]*?)(?:\\bWHERE\\b|$)`,
    "i",
  );
  const columnAssignPattern = new RegExp(`\\b${column}\\s*=`, "i");

  const starts = [...source.matchAll(tableStartPattern)]
    .map((match) => match.index ?? -1)
    .filter((index) => index >= 0)
    // 排除纯字符串比对谓词（例如测试/诊断中的 startsWith("UPDATE ...")），保留 sql.unsafe("UPDATE ...")。
    .filter(
      (index) =>
        !/\.\s*(?:startsWith|includes|endsWith)\s*\(\s*["']$/.test(
          source.slice(Math.max(0, index - 80), index),
        ),
    );

  return starts.flatMap((index) => {
    const statementEnd = findSqlSegmentEnd(source, index);
    const text = source.slice(index, statementEnd);
    const setClause = setClausePattern.exec(text);
    const setText = setClause?.groups?.set ?? "";
    const dynamicSet = /\bSET\s+\$\{/.test(text);
    return columnAssignPattern.test(setText) || dynamicSet
      ? [{ index, text, dynamicSet }]
      : [];
  });
}

test("core state SQL scanner detects qualified, aliased, unsafe, and dynamic SET writes without false positives on sibling columns", () => {
  const findingsFixture = [
    "await tx`UPDATE public.findings AS f SET verify_status = 'confirmed' WHERE f.id = ${id}`",
    "await tx`UPDATE findings SET updated_at = now(), disposition = 'open' WHERE id = ${id}`",
    'await tx.unsafe("UPDATE findings SET verify_status = \'pending\' WHERE id = $1")',
    'query.startsWith("UPDATE findings SET verify_status = \'confirmed\'")',
  ].join("\n");
  assert.equal(directColumnUpdateSegments(findingsFixture, "findings", "verify_status").length, 2);

  const humanFixture = [
    "await tx`UPDATE human_requests SET checkpoint_status = 'blocked' WHERE id = ${id}`",
    "await tx`UPDATE human_requests SET status = 'closed' WHERE id = ${id}`",
    "await tx`UPDATE human_requests SET ${tx(patch)} WHERE id = ${id}`",
  ].join("\n");
  const humanSegments = directColumnUpdateSegments(humanFixture, "human_requests", "status");
  assert.equal(humanSegments.length, 2, "checkpoint_status 不得误报为 status，动态 SET 必须被捕获");
  assert.equal(humanSegments.filter((s) => s.dynamicSet).length, 1);
});

test("导入导出状态更新必须限定前置状态，禁止只按记录 ID 覆写", () => {
  for (const file of productionSourceFiles()) {
    const source = sourceFor(file);
    for (const table of ["data_imports", "data_exports"]) {
      for (const { text, dynamicSet } of directColumnUpdateSegments(source, table, "status")) {
        const where = /\bWHERE\b([\s\S]*?)(?:\bRETURNING\b|$)/i.exec(text)?.[1] ?? "";
        assert.equal(dynamicSet, false, `${file}: ${table} 禁止动态 SET 写入状态`);
        assert.match(where, /\bstatus\s*(?:=|IN\s*\()/i, `${file}: ${table} 缺少前置状态检查：${text}`);
      }
    }
  }
});

test("core state column direct SQL writers stay within the ratchet inventory across Scheduler production modules", () => {
  const productionFiles = productionSourceFiles();
  const productionFileSet = new Set(productionFiles);

  for (const spec of CORE_STATE_WRITE_SPECS) {
    for (const [allowedFile, meta] of Object.entries(spec.allowedFiles)) {
      assert.ok(
        productionFileSet.has(allowedFile),
        `${spec.id}: inventory entry ${allowedFile} must reference an existing production Scheduler file`,
      );
      assert.ok(meta.maxWrites >= 1, `${spec.id}: ${allowedFile} maxWrites must be >= 1`);
      assert.ok(meta.purpose.trim().length > 0, `${spec.id}: ${allowedFile} must document its boundary`);
    }

    const discovered = new Map<string, number>();
    for (const file of productionFiles) {
      const segments = directColumnUpdateSegments(sourceFor(file), spec.table, spec.column);
      if (segments.length === 0) continue;

      if (spec.forbiddenPrefixes?.some((prefix) => file.startsWith(prefix))) {
        assert.fail(`${spec.id}: forbidden module ${file} must never directly mutate ${spec.table}.${spec.column}`);
      }

      const dynamicWrites = segments.filter((s) => s.dynamicSet);
      assert.deepEqual(
        dynamicWrites,
        [],
        `${spec.id}: ${file} must not use unguarded dynamic SET on ${spec.table}`,
      );

      const allowed = spec.allowedFiles[file];
      assert.ok(
        allowed,
        `${spec.id}: unclassified direct SQL writer in ${file} (${segments.length} site(s)); route through domain seam instead of adding raw UPDATE`,
      );
      assert.ok(
        segments.length <= allowed.maxWrites,
        `${spec.id}: ${file} grew from ratchet max ${allowed.maxWrites} to ${segments.length} direct write site(s); consolidate instead of growing raw SQL writes`,
      );
      discovered.set(file, segments.length);
    }

    // 防止清单中残留已经删除所有写入点的过时豁免项（ratchet 必须同步收缩）。
    for (const allowedFile of Object.keys(spec.allowedFiles)) {
      assert.ok(
        (discovered.get(allowedFile) ?? 0) > 0,
        `${spec.id}: ${allowedFile} no longer has direct writes; shrink CORE_STATE_WRITE_SPECS ratchet`,
      );
    }
  }
});
