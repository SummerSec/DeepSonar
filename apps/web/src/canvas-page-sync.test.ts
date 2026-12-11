import assert from "node:assert/strict";
import test from "node:test";
import {
  appendUniqueRows,
  initializePageProgress,
  isInvalidCursorError,
  loadNextPageWithCursorRecovery,
  mergeRefreshedPage,
} from "./canvas-page-sync.js";
import { ApiRequestError } from "./login-error.js";

const rows = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => ({ id: String(from + i) }));

test("refresh keeps the previous keyset boundary after a new top item", () => {
  const loaded = [...rows(1, 100), { id: "101" }];
  const refreshed = [{ id: "0" }, ...rows(1, 49)];
  const merged = mergeRefreshedPage(refreshed, loaded);
  assert.equal(merged.length, 102);
  assert.equal(merged[50]?.id, "50");
  assert.equal(new Set(merged.map((row) => row.id)).size, merged.length);
});

test("load-more appends only unseen rows", () => {
  const merged = appendUniqueRows(rows(1, 3), [{ id: "3" }, { id: "4" }]);
  assert.deepEqual(merged.map((row) => row.id), ["1", "2", "3", "4"]);
});

test("exhausted findings and jobs pagination stays exhausted across polls", () => {
  const findings = initializePageProgress(null, { next_cursor: null, has_more: false });
  const jobs = initializePageProgress(null, { next_cursor: null, has_more: false });
  assert.deepEqual(initializePageProgress(findings, { next_cursor: "rewind", has_more: true }), findings);
  assert.deepEqual(initializePageProgress(jobs, { next_cursor: "rewind", has_more: true }), jobs);
});

test("isInvalidCursorError matches only explicit ApiRequestError INVALID_CURSOR", () => {
  assert.equal(
    isInvalidCursorError(new ApiRequestError({ method: "GET", path: "/jobs", status: 400, errorCode: "INVALID_CURSOR" })),
    true,
  );
  assert.equal(
    isInvalidCursorError(new ApiRequestError({ method: "GET", path: "/jobs", status: 409, errorCode: "CURSOR_GAP" })),
    false,
  );
  assert.equal(
    isInvalidCursorError(new ApiRequestError({ method: "GET", path: "/jobs", status: 500, errorCode: "INTERNAL_ERROR" })),
    false,
  );
  assert.equal(isInvalidCursorError(new Error("INVALID_CURSOR")), false);
});

test("loadNextPageWithCursorRecovery reloads page 1 and replaces rows on INVALID_CURSOR", async () => {
  const calls: Array<string | null> = [];
  let list = [{ id: "stale-1" }, { id: "stale-2" }];
  let cursor: string | null = "legacy-ms-cursor";
  let hasMore = true;
  let cleared = 0;
  let errors = 0;

  const outcome = await loadNextPageWithCursorRecovery({
    after: cursor,
    isCurrent: () => true,
    fetchPage: async (after) => {
      calls.push(after);
      if (after === "legacy-ms-cursor") {
        throw new ApiRequestError({ method: "GET", path: "/jobs", status: 400, errorCode: "INVALID_CURSOR" });
      }
      return { items: [{ id: "fresh-1" }], next_cursor: "micro-cursor-1", has_more: true };
    },
    onAppend: () => { throw new Error("must not append on INVALID_CURSOR"); },
    onReplace: (first) => { list = first.items; cursor = first.next_cursor; hasMore = first.has_more; },
    onClearCursor: () => { cleared += 1; cursor = null; hasMore = false; },
    onError: () => { errors += 1; },
  });

  assert.equal(outcome, "recovered");
  assert.deepEqual(calls, ["legacy-ms-cursor", null]);
  assert.equal(cleared, 1);
  assert.equal(errors, 0);
  assert.deepEqual(list, [{ id: "fresh-1" }]);
  assert.equal(cursor, "micro-cursor-1");
  assert.equal(hasMore, true);
});

test("loadNextPageWithCursorRecovery ignores stale responses after filter/Job/Canvas switch", async () => {
  let current = true;
  let mutated = false;
  let resolveReload!: (value: { items: Array<{ id: string }>; next_cursor: string | null; has_more: boolean }) => void;

  const promise = loadNextPageWithCursorRecovery<{ id: string }>({
    after: "legacy-ms-cursor",
    isCurrent: () => current,
    fetchPage: (after) => {
      if (after) {
        return Promise.reject(new ApiRequestError({ method: "GET", path: "/facts", status: 400, errorCode: "INVALID_CURSOR" }));
      }
      return new Promise<{ items: Array<{ id: string }>; next_cursor: string | null; has_more: boolean }>((resolve) => {
        resolveReload = resolve;
      });
    },
    onAppend: () => { mutated = true; },
    onReplace: () => { mutated = true; },
    onClearCursor: () => { /* cleared while still current before switch */ },
    onError: () => { mutated = true; },
  });

  await Promise.resolve();
  await Promise.resolve();
  // User switches filter/Canvas/Job while page-1 reload is still in flight.
  current = false;
  resolveReload({ items: [{ id: "late-page-1" }], next_cursor: "late-cursor", has_more: true });
  assert.equal(await promise, "ignored");
  assert.equal(mutated, false);
});

test("loadNextPageWithCursorRecovery does not reset cursor or list on non-INVALID_CURSOR errors", async () => {
  const calls: Array<string | null> = [];
  let cleared = 0;
  let replaced = 0;
  const errors: unknown[] = [];

  const outcome = await loadNextPageWithCursorRecovery({
    after: "valid-cursor",
    isCurrent: () => true,
    fetchPage: async (after) => {
      calls.push(after);
      throw new ApiRequestError({ method: "GET", path: "/events", status: 500, errorCode: "INTERNAL_ERROR" });
    },
    onAppend: () => { throw new Error("must not append"); },
    onReplace: () => { replaced += 1; },
    onClearCursor: () => { cleared += 1; },
    onError: (err) => { errors.push(err); },
  });

  assert.equal(outcome, "error");
  assert.deepEqual(calls, ["valid-cursor"]);
  assert.equal(cleared, 0);
  assert.equal(replaced, 0);
  assert.equal(errors.length, 1);
});
