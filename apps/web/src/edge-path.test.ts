import assert from "node:assert/strict";
import test from "node:test";
import {
  collectElkSectionPoints,
  orthogonalBusPoints,
  pathMidpoint,
  polylinePath,
  roundedPolylinePath,
  simplifyPolyline,
  snapOrthogonalEndpoints,
} from "./edge-path";

test("orthogonal bus is a three-segment gutter, not a diagonal", () => {
  const points = orthogonalBusPoints({ x: 0, y: 10 }, { x: 200, y: 110 });
  assert.deepEqual(points, [
    { x: 0, y: 10 },
    { x: 56, y: 10 },
    { x: 56, y: 110 },
    { x: 200, y: 110 },
  ]);
  assert.match(polylinePath(points), /^M 0 10 L 56 10 L 56 110 L 200 110$/);
});

test("same-column buses wrap above the cards instead of down the centerline", () => {
  const east = { x: 280, y: 80 };
  const west = { x: 0, y: 260 };
  const points = orthogonalBusPoints(east, west);
  assert.ok(points.length >= 4);
  for (const point of points.slice(1, -1)) {
    const insideCard = point.x > 0.5 && point.x < 279.5 && point.y > 80 && point.y < 260;
    assert.equal(insideCard, false, `bend ${point.x},${point.y} must not cut through the column`);
  }
});

test("colinear elk bends collapse so the path does not jitter", () => {
  const points = simplifyPolyline([
    { x: 0, y: 0 },
    { x: 10, y: 0 },
    { x: 20, y: 0 },
    { x: 20, y: 8 },
  ]);
  assert.deepEqual(points, [
    { x: 0, y: 0 },
    { x: 20, y: 0 },
    { x: 20, y: 8 },
  ]);
});

test("elk sections keep start, bends, and end in order", () => {
  assert.deepEqual(
    collectElkSectionPoints({
      startPoint: { x: 280, y: 80 },
      bendPoints: [{ x: 320, y: 80 }, { x: 320, y: 200 }],
      endPoint: { x: 400, y: 200 },
    }),
    [
      { x: 280, y: 80 },
      { x: 320, y: 80 },
      { x: 320, y: 200 },
      { x: 400, y: 200 },
    ],
  );
});

test("render path keeps the gutter bus but snaps to live handles", () => {
  const laid = orthogonalBusPoints({ x: 0, y: 10 }, { x: 200, y: 110 });
  assert.deepEqual(
    snapOrthogonalEndpoints(laid, { x: 4, y: 12 }, { x: 196, y: 108 }),
    [
      { x: 4, y: 12 },
      { x: 56, y: 12 },
      { x: 56, y: 108 },
      { x: 196, y: 108 },
    ],
  );
});

test("label sits on the polyline midpoint", () => {
  assert.deepEqual(
    pathMidpoint([
      { x: 0, y: 0 },
      { x: 10, y: 0 },
      { x: 10, y: 10 },
    ]),
    { x: 10, y: 0 },
  );
});

test("roundedPolylinePath emits smooth Q corners clamped to short segments", () => {
  const points = [
    { x: 0, y: 0 },
    { x: 40, y: 0 },
    { x: 40, y: 40 },
    { x: 100, y: 40 },
  ];
  const rounded = roundedPolylinePath(points, 8);
  assert.equal(rounded, "M 0 0 L 32 0 Q 40 0 40 8 L 40 32 Q 40 40 48 40 L 100 40");

  // 短段长度为 6 时，最大圆角半径必须钳位为 3，不回折越界。
  const tight = roundedPolylinePath(
    [
      { x: 0, y: 0 },
      { x: 6, y: 0 },
      { x: 6, y: 6 },
    ],
    12,
  );
  assert.equal(tight, "M 0 0 L 3 0 Q 6 0 6 3 L 6 6");
  assert.equal(roundedPolylinePath([{ x: 0, y: 0 }, { x: 20, y: 0 }], 8), "M 0 0 L 20 0");
});
