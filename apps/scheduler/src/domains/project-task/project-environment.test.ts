import assert from "node:assert/strict";
import test from "node:test";
import { readProjectEnvironment, setProjectEnvironmentReaderForTests } from "./project-environment.js";

/** 用最小的假 sql 标签返回固定行，避免依赖真实 PostgreSQL。 */
function fakeDb(rows: unknown[] | (() => never)) {
  const tag = async () => (typeof rows === "function" ? rows() : rows);
  return tag as never;
}

test("#1320 项目默认环境三态与读取失败分开", async () => {
  const configured = await readProjectEnvironment(fakeDb([{ env: { software: "openharmony", version: "2.0" } }]), "p");
  assert.deepEqual(configured, { state: "configured", value: { software: "openharmony", version: "2.0" } });

  assert.deepEqual(await readProjectEnvironment(fakeDb([{ env: undefined }]), "p"), { state: "absent" });
  assert.deepEqual(await readProjectEnvironment(fakeDb([]), "p"), { state: "unavailable" },
    "查不到项目行不能当成未配置");
  assert.deepEqual(
    await readProjectEnvironment(fakeDb(() => { throw new Error('column config_json does not exist'); }), "p"),
    { state: "unavailable" },
    "读取失败必须是 unavailable，不能静默当作未配置");
});

test("#1320 读取端口可替换且能恢复", async () => {
  try {
    setProjectEnvironmentReaderForTests(async () => ({ state: "unavailable" }));
    assert.deepEqual(await readProjectEnvironment(fakeDb([]), "p"), { state: "unavailable" });
  } finally {
    setProjectEnvironmentReaderForTests(null);
  }
  assert.deepEqual(await readProjectEnvironment(fakeDb([{ env: undefined }]), "p"), { state: "absent" },
    "恢复后必须回到真实读取逻辑");
});
