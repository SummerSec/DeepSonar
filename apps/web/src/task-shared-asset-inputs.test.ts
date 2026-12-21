import assert from "node:assert/strict";
import test from "node:test";
import {
  applySupersededVersionUpdate,
  buildUseAssetInTaskUrl,
  deduplicateTaskSharedAssetInputs,
  parseInitialTaskSharedAssetInputs,
  removeTaskSharedAssetInput,
  toCreateTaskSharedAssetInputsPayload,
} from "./task-shared-asset-inputs.js";

const V1 = "11111111-1111-4111-8111-111111111111";
const V2 = "22222222-2222-4222-8222-222222222222";
const SHA1 = "a".repeat(64);
const SHA2 = "b".repeat(64);

test("buildUseAssetInTaskUrl and parseInitialTaskSharedAssetInputs roundtrip cleanly and deduplicate state + query", () => {
  const url = buildUseAssetInTaskUrl("proj-1", {
    id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    logical_key: "bin/payment.apk",
    version: 2,
    version_id: V1,
    content_sha256: SHA1.toUpperCase(),
  });
  assert.ok(url.startsWith("/projects/proj-1/tasks?"));
  const query = new URLSearchParams(url.split("?")[1]);

  const parsedFromQuery = parseInitialTaskSharedAssetInputs(query, null);
  assert.equal(parsedFromQuery.length, 1);
  assert.deepEqual(parsedFromQuery[0], {
    asset_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    key: "bin/payment.apk",
    version: 2,
    version_id: V1,
    content_sha256: SHA1,
  });

  // 同时传入 state 与同版本 query 时自动合并去重，保留更完整元数据。
  const parsedCombined = parseInitialTaskSharedAssetInputs(query, {
    sharedAssetInputs: [{
      asset_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      key: "bin/payment.apk",
      version: 2,
      version_id: V1,
      content_sha256: SHA1,
      scope_type: "project",
      bytes: 4096,
    }],
  });
  assert.equal(parsedCombined.length, 1);
  assert.equal(parsedCombined[0]?.bytes, 4096);
});

test("toCreateTaskSharedAssetInputsPayload returns undefined when empty so default task creation sends zero extra fields", () => {
  assert.equal(toCreateTaskSharedAssetInputsPayload([]), undefined);
  assert.deepEqual(
    toCreateTaskSharedAssetInputsPayload([
      { key: "a.apk", version: 1, version_id: V1, content_sha256: SHA1.toUpperCase() },
      { key: "a.apk", version: 1, version_id: V1, content_sha256: SHA1 },
    ]),
    [{ version_id: V1, content_sha256: SHA1 }],
  );
});

test("applySupersededVersionUpdate and removeTaskSharedAssetInput perform explicit user recovery without silent mutation", () => {
  const drafts = deduplicateTaskSharedAssetInputs([
    { key: "bin/payment.apk", version: 1, version_id: V1, content_sha256: SHA1 },
  ]);
  const updated = applySupersededVersionUpdate(drafts, {
    asset_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    key: "bin/payment.apk",
    selected_version_id: V1,
    selected_version: 1,
    current_version_id: V2,
    current_version: 2,
    current_sha256: SHA2,
  });
  assert.equal(updated.length, 1);
  assert.equal(updated[0]?.version, 2);
  assert.equal(updated[0]?.version_id, V2);
  assert.equal(updated[0]?.content_sha256, SHA2);

  const removed = removeTaskSharedAssetInput(updated, V2);
  assert.deepEqual(removed, []);
});
