import assert from "node:assert/strict";
import test from "node:test";
import { normalizeRuntimeToolRequestKey } from "@deepsonar/shared-types";
import { ControlInputError } from "../../control-input.js";
import { ToolGovernanceHttpError } from "./tool-observability.js";
import {
  executeAgentSubmitRuntimeToolRequest,
  sanitizeToolRequestText,
  validateReviewDecision,
} from "./tool-requests.js";

test("normalizeRuntimeToolRequestKey folds whitespace, underscores and case", () => {
  assert.equal(normalizeRuntimeToolRequestKey("  Python_Docx  Tools  "), "python-docx-tools");
  assert.equal(normalizeRuntimeToolRequestKey("___"), "___".replace(/_/g, ""));
  assert.equal(normalizeRuntimeToolRequestKey("\u0000\u0007"), "");
});

test("normalizeRuntimeToolRequestKey runs linearly on long hyphen inputs and boundary lengths", () => {
  const start = Date.now();
  assert.equal(normalizeRuntimeToolRequestKey("-".repeat(50_000) + "ffuf" + "-".repeat(50_000)), "ffuf");
  assert.ok(Date.now() - start < 100, "normalization should remain linear");
  assert.equal(normalizeRuntimeToolRequestKey("a".repeat(127) + "-b"), "a".repeat(127));
  assert.equal(normalizeRuntimeToolRequestKey("a".repeat(128) + "-b"), "a".repeat(128));
  assert.equal(normalizeRuntimeToolRequestKey("foo\u00A0bar\u0001baz\u007f"), "foo-bar-baz");
  assert.equal(normalizeRuntimeToolRequestKey(" - _ - "), "");
});

test("sanitizeToolRequestText redacts secret tokens before persistence", () => {
  const result = sanitizeToolRequestText("need tool with api_key=sk-1234567890abcdef", 500);
  assert.ok(result);
  assert.equal(result.includes("sk-1234567890abcdef"), false);
});

test("validateReviewDecision enforces reason, version and merge invariants", () => {
  const id = "00000000-0000-4000-8000-000000000001";
  const other = "00000000-0000-4000-8000-000000000002";

  assert.throws(
    () => validateReviewDecision(id, { status: "rejected" }),
    (err: unknown) => err instanceof ToolGovernanceHttpError && err.errorCode === "DECISION_REASON_REQUIRED",
  );
  assert.throws(
    () => validateReviewDecision(id, { status: "implemented" }),
    (err: unknown) => err instanceof ToolGovernanceHttpError && err.errorCode === "RESOLVED_VERSION_REQUIRED",
  );
  assert.throws(
    () => validateReviewDecision(id, { status: "merged" }),
    (err: unknown) => err instanceof ToolGovernanceHttpError && err.errorCode === "MERGED_INTO_REQUIRED",
  );
  assert.throws(
    () => validateReviewDecision(id, { status: "merged", merged_into_id: id }),
    (err: unknown) => err instanceof ToolGovernanceHttpError && err.errorCode === "MERGE_SELF_FORBIDDEN",
  );
  assert.throws(
    () => validateReviewDecision(id, { status: "planned", merged_into_id: other }),
    (err: unknown) => err instanceof ToolGovernanceHttpError && err.errorCode === "MERGED_INTO_UNEXPECTED",
  );

  const ok = validateReviewDecision(id, {
    status: "implemented",
    resolved_in_version: "1.5.0",
    decision_reason: "已纳入下一版镜像构建",
  });
  assert.equal(ok.nextStatus, "implemented");
  assert.equal(ok.resolvedInVersion, "1.5.0");
  assert.equal(ok.mergedIntoId, null);
});

test("executeAgentSubmitRuntimeToolRequest returns RepairFeedback on invalid payload", async () => {
  const fakeDb = (() => {
    throw new Error("should not query DB on schema rejection");
  }) as never;

  await assert.rejects(
    () =>
      executeAgentSubmitRuntimeToolRequest(fakeDb, {
        projectId: "00000000-0000-4000-8000-000000000001",
        jobId: "00000000-0000-4000-8000-000000000002",
        attemptId: null,
        frozenImageKey: "deepsonar-base",
        frozenImageVersionId: null,
        idempotencyKey: null,
        rawInput: {
          tool_name: "jq",
          reason: "x",
        },
      }),
    (err: unknown) =>
      err instanceof ControlInputError
      && err.retryable === true
      && Boolean(err.nextAction && err.nextAction.length > 0)
      && err.repairCategory === "model_correctable",
  );
});

test("executeAgentSubmitRuntimeToolRequest rejects non-normalizable tool_name with RepairFeedback", async () => {
  const fakeDb = (() => {
    throw new Error("should not query DB when tool_name normalizes to empty");
  }) as never;

  await assert.rejects(
    () =>
      executeAgentSubmitRuntimeToolRequest(fakeDb, {
        projectId: "00000000-0000-4000-8000-000000000001",
        jobId: "00000000-0000-4000-8000-000000000002",
        attemptId: null,
        frozenImageKey: "deepsonar-base",
        frozenImageVersionId: null,
        idempotencyKey: null,
        rawInput: {
          tool_name: "___",
          reason: "需要 JSON 处理工具用于解析接口响应",
        },
      }),
    (err: unknown) =>
      err instanceof ControlInputError
      && err.path === "tool_name"
      && err.retryable === true,
  );
});
