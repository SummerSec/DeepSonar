import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";

const read = (relative) => readFileSync(fileURLToPath(new URL(relative, import.meta.url)), "utf8");

// 此门禁在安装依赖前运行，只依赖 Node。排除类型引用以及注释中的示例。
function poolContract(source) {
  const code = source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/gu, "");
  const runtime = code.replace(/\btypeof\s+import\s*\([^)]*\)/gu, "");
  const importsDb = /\bimport\s*(?:\(\s*|(?:\*\s+as\s+\w+|\{[^}]*\})\s+from\s*)["'](?:\.\.?\/)+db\.js["']/u.test(runtime);
  if (!importsDb) return "unrelated";
  if (/\bsql\s*\??\.\s*end\s*\(/u.test(code)) return "closed";
  // 部分临时库测试在 finally 中使用外层变量或批量关闭一组连接。
  for (const [, alias] of code.matchAll(/\b(\w+)\s*=\s*sql\s*;/gu)) {
    if (new RegExp(`\\b${alias}\\s*\\??\\.end\\s*\\(`, "u").test(code)) return "closed";
    if (new RegExp(`const clients = \\[[^;]*\\[${alias}\\]`, "u").test(code)
      && /clients\.map\(\(client\) => client\.end\(/u.test(code)) return "closed";
  }
  return "missing";
}

test("新增共享连接池测试不能漏关，也不能用独立连接的 end 冒充", () => {
  const fixture = 'const { sql } = await import("../../db.js");';
  assert.equal(poolContract(fixture), "missing");
  assert.equal(poolContract(fixture + "await admin.end(); // sql.end()"), "missing");
  assert.equal(poolContract(fixture + "await sql.end({ timeout: 5 });"), "closed");
  assert.equal(poolContract('import { sql } from "./db.js";'), "missing");
  assert.equal(poolContract('import type { sql } from "./db.js";'), "unrelated");
  assert.equal(poolContract('type Db = typeof import("./db.js").sql;'), "unrelated");
});

test("扫描 scheduler 所有运行时导入 db.js 的集成测试", () => {
  const root = fileURLToPath(new URL(".", import.meta.url));
  const files = readdirSync(root, { recursive: true }).filter(file => file.endsWith(".integration.test.ts"));
  const covered = files.map(file => [file, poolContract(read(file))]).filter(([, status]) => status !== "unrelated");
  assert.ok(covered.length >= targets.length, "未发现预期的共享连接池测试");
  for (const { file } of targets) assert.equal(poolContract(read(file)), "closed", file);
  assert.deepEqual(covered.filter(([, status]) => status === "missing").map(([file]) => file), []);
});

const targets = [
  { name: "overview", file: "./domains/dashboard/overview.integration.test.ts", hasAppClose: true },
  { name: "quality", file: "./domains/dashboard/quality.integration.test.ts", hasAppClose: true },
  { name: "export", file: "./transfer/export.integration.test.ts", hasAppClose: false },
];

for (const { name, file, hasAppClose } of targets) {
  test(`${name} 在 teardown 末尾显式关闭共享 sql 池`, () => {
    const source = read(file);
    assert.match(source, /sql\.end\(/, `${name}: 缺少 sql.end(...) 调用`);
    assert.doesNotMatch(source, /process\.exit/, `${name}: 不允许用 process.exit 强制退出`);

    const endIndex = source.indexOf("sql.end(");
    if (hasAppClose) {
      const closeIndex = source.lastIndexOf("app.close()");
      assert.ok(closeIndex >= 0, `${name}: 应存在 app.close()`);
      assert.ok(endIndex > closeIndex, `${name}: sql.end 必须在 app.close() 之后`);
    } else {
      const finallyIndex = source.lastIndexOf("finally");
      assert.ok(finallyIndex >= 0, `${name}: 应存在 finally 块`);
      assert.ok(endIndex > finallyIndex, `${name}: sql.end 必须位于 finally 内`);
    }
  });
}

test("db.ts 的 idle_timeout 仍引用 config.db.idleTimeoutSec", () => {
  const source = read("./db.ts");
  assert.match(
    source,
    /idle_timeout:\s*config\.db\.idleTimeoutSec/,
    "不得偷偷改动生产 idle_timeout 配置",
  );
});
