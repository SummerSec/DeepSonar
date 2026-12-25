import assert from "node:assert/strict";
import test from "node:test";
import { normalizeAdmissionToolsManifest } from "./tool-manifest.js";

test("normalizeAdmissionToolsManifest 兼容对象数组与字符串数组并去重", () => {
  const tools = normalizeAdmissionToolsManifest([
    { name: "git", version: "2.39.5", capabilities: ["source-control"] },
    { name: "@deepseek-ai/dsh-tool-fs", version: "0.2.2-rc.1" },
    "chromium@151.0.7922.71",
    "jadx",
    { name: "jadx", version: "1.5.1", capabilities: ["apk"] },
  ]);
  assert.deepEqual(tools, [
    { name: "git", version: "2.39.5", capabilities: ["source-control"] },
    { name: "chromium", version: "151.0.7922.71" },
    { name: "jadx", version: "1.5.1", capabilities: ["apk"] },
  ]);
});

test("normalizeAdmissionToolsManifest 对空数组或仅含内部依赖的清单 fail closed", () => {
  assert.throws(() => normalizeAdmissionToolsManifest([]), /at least one tool entry/);
  assert.throws(
    () => normalizeAdmissionToolsManifest([{ name: "@deepseek-ai/dsh-tool-bash", version: "0.2.2-rc.1" }]),
    /at least one tool entry/,
  );
  assert.throws(() => normalizeAdmissionToolsManifest("invalid"), /must be an array/);
});
