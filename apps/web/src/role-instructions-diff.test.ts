import assert from "node:assert/strict";
import test from "node:test";
import { composePreviewInstructions, computeLineDiff } from "./role-instructions-diff";

test("computeLineDiff normalizes CRLF and produces exact equal/remove/add lines", () => {
  const result = computeLineDiff("line1\r\nline2\r\nline3", "line1\nline2-updated\nline3\nline4");
  assert.deepEqual(result.summary, { added: 2, removed: 1, unchanged: 2, truncated: false });
  assert.deepEqual(result.lines.map((line) => [line.kind, line.text]), [
    ["equal", "line1"],
    ["remove", "line2"],
    ["add", "line2-updated"],
    ["equal", "line3"],
    ["add", "line4"],
  ]);
});

test("computeLineDiff handles identical and empty inputs without spurious diffs", () => {
  assert.deepEqual(computeLineDiff("", "").summary, { added: 0, removed: 0, unchanged: 0, truncated: false });
  const same = computeLineDiff("a\nb", "a\r\nb");
  assert.deepEqual(same.summary, { added: 0, removed: 0, unchanged: 2, truncated: false });
});

test("computeLineDiff falls back cleanly on very large inputs", () => {
  const a = Array.from({ length: 600 }, (_, i) => `old-${i}`).join("\n");
  const b = Array.from({ length: 600 }, (_, i) => `new-${i}`).join("\n");
  const diff = computeLineDiff(a, b);
  assert.equal(diff.summary.truncated, true);
  assert.equal(diff.summary.removed, 600);
  assert.equal(diff.summary.added, 600);
});

test("composePreviewInstructions mirrors append and replace composition", () => {
  assert.equal(composePreviewInstructions("BASE", "append", ""), "BASE");
  assert.equal(composePreviewInstructions("BASE", "append", "EXTRA"), "BASE\n\nEXTRA");
  assert.equal(composePreviewInstructions("BASE", "replace", "CUSTOM"), "CUSTOM");
  assert.equal(composePreviewInstructions("", "append", "ONLY"), "ONLY");
});
