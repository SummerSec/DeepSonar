import assert from "node:assert/strict";
import test from "node:test";
import { cursorErrorHttpStatus, decodeCursor, encodeCursor, pageLimit, QueryParameterError } from "./pagination.js";

function rawCursor(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

test("pagination cursors are opaque and kind scoped", () => {
  const cursor = encodeCursor({ kind: "jobs", id: "abc", created_at: "2026-08-04T00:00:00.000000Z" });
  assert.equal(decodeCursor(cursor, "jobs"), null);
  assert.equal(decodeCursor(cursor, "findings"), null);
  assert.equal(decodeCursor("not-a-cursor", "jobs"), null);
});

test("database keyset cursors reject decodable invalid casts before SQL", () => {
  const stamp = "2026-08-04T00:00:00.000000Z";
  assert.equal(
    decodeCursor(rawCursor({ v: 1, kind: "jobs", id: "not-a-uuid", created_at: stamp }), "jobs"),
    null,
  );
  assert.equal(
    decodeCursor(rawCursor({ v: 1, kind: "findings", id: "00000000-0000-0000-0000-000000000001", created_at: "not-a-time" }), "findings"),
    null,
  );
  assert.equal(
    decodeCursor(rawCursor({ v: 1, kind: "events", id: "0", created_at: stamp }), "events"),
    null,
  );
  assert.equal(
    decodeCursor(rawCursor({ v: 1, kind: "events", id: "-1", created_at: stamp }), "events"),
    null,
  );
  assert.equal(
    decodeCursor(rawCursor({ v: 1, kind: "events", id: Number.MAX_SAFE_INTEGER + 1, created_at: stamp }), "events"),
    null,
  );
  assert.equal(
    decodeCursor(rawCursor({ v: 1, kind: "events", id: "9223372036854775808", created_at: stamp }), "events"),
    null,
  );
  assert.equal(
    decodeCursor(rawCursor({ v: 1, kind: "events", id: "9223372036854775807", created_at: stamp }), "events")?.id,
    "9223372036854775807",
  );
});

test("SQL keyset cursors require 6-digit PostgreSQL microseconds and reject legacy 3-digit ms cursors", () => {
  const uuid = "00000000-0000-0000-0000-000000000001";
  const microStamp = "2026-08-04T00:00:00.123456Z";
  const legacyMsStamp = "2026-08-04T00:00:00.123Z";
  for (const kind of ["jobs", "findings", "facts"] as const) {
    const valid = encodeCursor({ kind, id: uuid, created_at: microStamp });
    assert.deepEqual(decodeCursor(valid, kind), { v: 1, kind, id: uuid, created_at: microStamp });
    const legacy = encodeCursor({ kind, id: uuid, created_at: legacyMsStamp });
    assert.equal(decodeCursor(legacy, kind), null, `${kind} must reject legacy 3-digit ms cursor`);
    assert.equal(
      decodeCursor(encodeCursor({ kind, id: uuid, created_at: "2026-02-30T00:00:00.123456Z" }), kind),
      null,
      `${kind} must reject invalid calendar dates`,
    );
  }
  const validEvent = encodeCursor({ kind: "events", id: "42", created_at: microStamp });
  assert.deepEqual(decodeCursor(validEvent, "events"), { v: 1, kind: "events", id: "42", created_at: microStamp });
  assert.equal(
    decodeCursor(encodeCursor({ kind: "events", id: "42", created_at: legacyMsStamp }), "events"),
    null,
    "events must reject legacy 3-digit ms cursor",
  );
  // Stream cursors keep attempt_id + seq contract untouched.
  const streamCursor = encodeCursor({ kind: "stream", attempt_id: "attempt-1", seq: 7 });
  assert.deepEqual(decodeCursor(streamCursor, "stream"), { v: 1, kind: "stream", attempt_id: "attempt-1", seq: 7 });
});

test("page limit is capped for bounded list endpoints", () => {
  assert.equal(pageLimit("5000"), 50);
  assert.equal(pageLimit("7"), 7);
  assert.equal(pageLimit(undefined), 50);
  // #490: malformed / non-positive limits are a client error, not a silent fallback.
  assert.throws(() => pageLimit("0"), QueryParameterError);
  assert.throws(() => pageLimit("abc"), QueryParameterError);
  assert.throws(() => pageLimit("-1"), QueryParameterError);
});

test("cursor errors use bad-request for malformed cursors and conflict for gaps", () => {
  assert.equal(cursorErrorHttpStatus("INVALID_CURSOR"), 400);
  assert.equal(cursorErrorHttpStatus("CURSOR_GAP"), 409);
});
