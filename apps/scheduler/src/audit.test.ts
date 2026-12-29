import assert from "node:assert/strict";
import test from "node:test";
import {
  assertAuditJsonObject,
  credentialAuditState,
  insertAuditLog,
  recordDurableSystemAudit,
  summarizeCredentialMetadata,
} from "./audit.js";

test("Credential metadata audit summary excludes arbitrary sensitive values", () => {
  const secret = "do-not-write-this-token-anywhere";
  const metadata = {
    [`${secret}-metadata-key`]: "arbitrary value",
    base_url: `http://127.0.0.1/v1?token=${secret}`,
    allowed_model_ids: [secret],
    max_concurrent: 4,
    model_concurrency: { [secret]: 2 },
    token: secret,
    Authorization: `Bearer ${secret}`,
    nested: { password: secret },
  };

  const summary = summarizeCredentialMetadata(metadata);
  const serialized = JSON.stringify(summary);
  assert.equal(serialized.includes(secret), false);
  assert.match(String(summary.metadata_shape_sha256), /^[0-9a-f]{64}$/);
  assert.equal(summary.metadata_key_count, 8);
  assert.equal(summary.base_url_present, true);
  assert.equal(summary.model_concurrency_present, true);
  assert.equal(summary.model_concurrency_count, 1);
  assert.equal(summary.max_concurrent_present, true);
  assert.equal(summary.max_concurrent, 4);
});

test("credential.update audit state keeps useful identity and metadata change evidence", () => {
  const before = credentialAuditState({
    name: "primary",
    provider: "anthropic",
    projectId: "project-before",
    metadata: { base_url: "http://127.0.0.1/v1", allowed_model_ids: ["claude-sonnet-4-5"] },
  });
  const after = credentialAuditState({
    name: "primary-renamed",
    provider: "anthropic",
    projectId: "project-after",
    metadata: { base_url: "http://127.0.0.1/v2", max_concurrent: 8 },
  });

  assert.equal(before.name, "primary");
  assert.equal(before.provider, "anthropic");
  assert.equal(before.project_id, "project-before");
  const beforeMetadata = before.metadata as Record<string, unknown>;
  assert.equal(beforeMetadata.metadata_key_count, 2);
  assert.equal(after.name, "primary-renamed");
  assert.equal(after.project_id, "project-after");
  const afterMetadata = after.metadata as Record<string, unknown>;
  assert.equal(afterMetadata.metadata_key_count, 2);
  assert.equal(afterMetadata.max_concurrent, 8);
  assert.notEqual(beforeMetadata.metadata_shape_sha256, afterMetadata.metadata_shape_sha256);
});

test("assertAuditJsonObject rejects non-object values for before and after", () => {
  assert.equal(assertAuditJsonObject(undefined, "before"), null);
  assert.equal(assertAuditJsonObject(null, "after"), null);
  assert.deepEqual(assertAuditJsonObject({ ok: true }, "after"), { ok: true });
  const nullProto = Object.assign(Object.create(null), { k: 1 });
  assert.equal(assertAuditJsonObject(nullProto, "before"), nullProto);

  const invalidValues: unknown[] = [
    '{"double":"encoded"}',
    "plain-string",
    ["array", "value"],
    42,
    true,
    false,
    new Date("2026-12-29T00:00:00.000Z"),
  ];
  for (const field of ["before", "after"] as const) {
    for (const invalid of invalidValues) {
      assert.throws(
        () => assertAuditJsonObject(invalid, field),
        (err: unknown) => err instanceof TypeError && err.message.includes(`audit_logs.${field}_json`),
      );
    }
  }
});

test("insertAuditLog rejects non-object before/after even when cast as never or bestEffort=true", async () => {
  let called = false;
  const db = async () => {
    called = true;
    return [{ id: "1", at: "2026-12-29T00:00:00.000Z" }];
  };

  for (const invalid of ["{\"x\":1}", [1, 2], 123, true] as unknown[]) {
    await assert.rejects(
      () => insertAuditLog(db, { action: "test.after", after: invalid as never, bestEffort: true }),
      TypeError,
    );
    await assert.rejects(
      () => insertAuditLog(db, { action: "test.before", before: invalid as never }),
      TypeError,
    );
    await assert.rejects(
      () => recordDurableSystemAudit({ action: "test.system", after: invalid as never }, db),
      TypeError,
    );
  }
  assert.equal(called, false);
});

test("insertAuditLog supports narrow db mocks, custom actors, bestEffort, and returns { id, at }", async () => {
  const captured: unknown[][] = [];
  const narrowDb = async (_strings: TemplateStringsArray, ...values: unknown[]) => {
    captured.push(values);
    return [{ id: 9001n, at: new Date("2026-12-29T01:02:03.000Z") }];
  };

  const result = await insertAuditLog(narrowDb, {
    actorType: "internal",
    actorId: "job:abc",
    action: "shared_asset.publish",
    projectId: "proj-1",
    resourceType: "shared_asset",
    resourceId: "asset-1",
    requestId: "req-1",
    ip: "127.0.0.1",
    userAgent: "test-agent",
    before: { status: "draft" },
    after: { status: "active" },
    result: "ok",
    errorCode: null,
  });

  assert.deepEqual(result, { id: "9001", at: "2026-12-29T01:02:03.000Z" });
  assert.equal(captured.length, 1);
  assert.deepEqual(captured[0], [
    "internal",
    "job:abc",
    "shared_asset.publish",
    "proj-1",
    "shared_asset",
    "asset-1",
    "req-1",
    "127.0.0.1",
    "test-agent",
    { status: "draft" },
    { status: "active" },
    "ok",
    null,
  ]);

  let swallowed: unknown = null;
  const failingDb = async () => {
    throw new Error("db_unavailable");
  };
  const fallback = await insertAuditLog(failingDb, {
    action: "best_effort.write",
    after: { ok: true },
    bestEffort: true,
    onError: (err) => { swallowed = err; },
  });
  assert.deepEqual(fallback, { id: "", at: "" });
  assert.ok(swallowed instanceof Error && swallowed.message === "db_unavailable");
});

test("insertAuditLog bypasses db.json when before/after are explicitly null so SQL receives NULL instead of 'null'::jsonb", async () => {
  const jsonCalls: unknown[] = [];
  const captured: unknown[][] = [];
  const dbWithJson = Object.assign(
    async (_strings: TemplateStringsArray, ...values: unknown[]) => {
      captured.push(values);
      return [{ id: "42", at: "2026-12-29T02:00:00.000Z" }];
    },
    {
      json: (value: unknown) => {
        jsonCalls.push(value);
        return { wrapped: value };
      },
    },
  );

  const res = await insertAuditLog(dbWithJson, {
    action: "test.explicit_nulls",
    before: null,
    after: null,
  });
  assert.deepEqual(res, { id: "42", at: "2026-12-29T02:00:00.000Z" });
  assert.equal(jsonCalls.length, 0, "db.json must not be called for null before/after");
  assert.equal(captured[0]![9], null);
  assert.equal(captured[0]![10], null);
});
