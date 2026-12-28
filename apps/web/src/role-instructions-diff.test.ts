import assert from "node:assert/strict";
import test from "node:test";
import {
  buildCollapsedDiffBlocks,
  buildSplitDiffBlocks,
  buildSplitDiffRows,
  composePreviewInstructions,
  computeLineDiff,
} from "./role-instructions-diff";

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

test("buildCollapsedDiffBlocks folds distant unchanged spans and keeps 1-line gaps inline", () => {
  const before = Array.from({ length: 20 }, (_, i) => `line-${i + 1}`);
  const after = [...before];
  after[1] = "line-2-mod";
  after[18] = "line-19-mod";
  const diff = computeLineDiff(before.join("\n"), after.join("\n"));

  const collapsed = buildCollapsedDiffBlocks(diff.lines, { contextLines: 3 });
  const folds = collapsed.filter((b) => b.type === "collapsed");
  assert.equal(folds.length, 1);
  // 变更点在 index 1(rm/add->lines 1,2) 与 index 18；中间有 16 行未改动，减去前后各 3 行上下文后折叠 10 行
  assert.equal(folds[0]!.hiddenCount, 10);

  // 单独展开该折叠块
  const expandedOne = buildCollapsedDiffBlocks(diff.lines, {
    contextLines: 3,
    expandedBlockIds: new Set([folds[0]!.id]),
  });
  assert.equal(expandedOne.some((b) => b.type === "collapsed"), false);
  assert.equal(expandedOne.length, diff.lines.length);

  // 全部无变化返回空数组
  const identical = computeLineDiff("a\nb\nc", "a\nb\nc");
  assert.deepEqual(buildCollapsedDiffBlocks(identical.lines), []);

  // 仅 1 行未改动夹在两段变更之间时不折叠
  const oneGap = computeLineDiff(
    ["a", "b", "c", "d", "e", "f", "g", "h", "i"].join("\n"),
    ["a-x", "b", "c", "d", "e", "f", "g", "h", "i-x"].join("\n"),
  );
  const oneGapBlocks = buildCollapsedDiffBlocks(oneGap.lines, { contextLines: 3 });
  assert.equal(oneGapBlocks.some((b) => b.type === "collapsed"), false);
});

test("buildSplitDiffRows and buildSplitDiffBlocks pair remove/add hunks and share fold IDs", () => {
  const diff = computeLineDiff(
    "keep1\nold1\nold2\nkeep2\nonly-del\nkeep3",
    "keep1\nnew1\nkeep2\nkeep3\nonly-add",
  );
  const rows = buildSplitDiffRows(diff.lines);
  assert.deepEqual(
    rows.map((r) => [r.left?.text ?? null, r.right?.text ?? null]),
    [
      ["keep1", "keep1"],
      ["old1", "new1"],
      ["old2", null],
      ["keep2", "keep2"],
      ["only-del", null],
      ["keep3", "keep3"],
      [null, "only-add"],
    ],
  );

  const before = Array.from({ length: 18 }, (_, i) => `row-${i + 1}`);
  const after = [...before];
  after[0] = "row-1-changed";
  after[17] = "row-18-changed";
  const longDiff = computeLineDiff(before.join("\n"), after.join("\n"));
  const unifiedFolds = buildCollapsedDiffBlocks(longDiff.lines, { contextLines: 2 })
    .filter((b) => b.type === "collapsed")
    .map((b) => b.id);
  const splitFolds = buildSplitDiffBlocks(longDiff.lines, { contextLines: 2 })
    .filter((b) => b.type === "collapsed")
    .map((b) => b.id);
  assert.deepEqual(splitFolds, unifiedFolds);
  assert.equal(splitFolds.length, 1);
  const splitExpanded = buildSplitDiffBlocks(longDiff.lines, {
    contextLines: 2,
    expandedBlockIds: new Set(splitFolds),
  });
  assert.equal(splitExpanded.some((b) => b.type === "collapsed"), false);
});
