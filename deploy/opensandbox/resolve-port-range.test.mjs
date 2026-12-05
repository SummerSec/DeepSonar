// #349 follow-up: the Windows exclusion list moves on every boot, so the
// egress sidecar port range has to be derived at deploy time instead of being
// frozen in config.toml. These cases pin the parsing and gap math without
// depending on the host's current exclusion state.
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CANDIDATE_MAX,
  CANDIDATE_MIN,
  MIN_GAP_PORTS,
  parseExcludedRanges,
  pickWidestGap,
  rewritePortRange,
} from "./resolve-port-range.mjs";

const here = dirname(fileURLToPath(import.meta.url));

test("parses the localized netsh table by shape, not by header text", () => {
  const chinese = [
    "",
    "协议 tcp 端口排除范围",
    "",
    "开始端口    结束端口",
    "----------    --------",
    "      1462        1462",
    "     31061       31160",
    "     50000       50059     *",
    "",
    "* - 管理的端口排除。",
    "",
  ].join("\r\n");
  assert.deepEqual(parseExcludedRanges(chinese), [[1462, 1462], [31061, 31160], [50000, 50059]]);

  const english = [
    "Protocol tcp Port Exclusion Ranges",
    "",
    "Start Port    End Port",
    "----------    --------",
    "     42993       43092",
    "",
  ].join("\n");
  assert.deepEqual(parseExcludedRanges(english), [[42993, 43092]]);
});

test("ignores header rows, separators and malformed bounds", () => {
  const junk = [
    "Start Port    End Port",
    "----------    --------",
    "     1        0",          // end < start
    "     70000    70001",      // above 65535
    "     abc      def",
    "     40000    40010",
  ].join("\n");
  assert.deepEqual(parseExcludedRanges(junk), [[40000, 40010]]);
});

test("picks the widest free gap inside the candidate window", () => {
  // The block that broke the 2026-12-05 deploy: 43397 sat inside 43393-43492.
  const observed = [[1462, 1462], [31061, 31160], [31161, 31260], [42993, 43092], [43093, 43192],
    [43193, 43292], [43293, 43392], [43393, 43492], [49764, 49863], [49864, 49963],
    [50000, 50059], [50060, 50159], [50160, 50259], [50260, 50359]];
  const gap = pickWidestGap(observed);
  assert.deepEqual(gap, { min: 43493, max: CANDIDATE_MAX, size: CANDIDATE_MAX - 43493 + 1 });
  assert.ok(gap.size >= MIN_GAP_PORTS);
});

test("no exclusion inside the window yields the whole window", () => {
  assert.deepEqual(pickWidestGap([[1462, 1462], [60000, 60010]]),
    { min: CANDIDATE_MIN, max: CANDIDATE_MAX, size: CANDIDATE_MAX - CANDIDATE_MIN + 1 });
});

test("a fully excluded window has no gap", () => {
  assert.equal(pickWidestGap([[30000, 60000]]), null);
});

test("gaps are compared by size, not by position", () => {
  // 40000-42000 (2001) beats 45000-45500 (501).
  assert.deepEqual(pickWidestGap([[42001, 44999], [45501, 49000]]),
    { min: 40000, max: 42000, size: 2001 });
});

test("rewrites only the two keys and keeps every comment", () => {
  const source = readFileSync(join(here, "config.toml"), "utf8");
  const rewritten = rewritePortRange(source, 43493, 49000);
  assert.match(rewritten, /^port_range_min = 43493$/mu);
  assert.match(rewritten, /^port_range_max = 49000$/mu);
  // Every other line survives byte for byte.
  const strip = (text) => text.split(/\r?\n/)
    .filter((line) => !/^port_range_(min|max)\s*=/u.test(line)).join("\n");
  assert.equal(strip(rewritten), strip(source));
});

test("a config without the keys is rejected instead of silently patched", () => {
  assert.throws(() => rewritePortRange("[docker]\nhost_ip = \"host.docker.internal\"\n", 1, 2),
    /missing port_range_min\/port_range_max/u);
});
