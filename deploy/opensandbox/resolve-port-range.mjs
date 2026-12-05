#!/usr/bin/env node
/**
 * Pick a host port range for the OpenSandbox egress sidecar that Windows will
 * actually let us bind (#349).
 *
 * Windows reserves dynamic port blocks for Hyper-V / WinNAT. The reserved
 * blocks are recomputed on every boot, so a hard-coded range in config.toml
 * goes stale: 40000-49000 was chosen to dodge 49152+, and later Hyper-V moved
 * a block to 42993-43492 — right back inside it. Binding a reserved port
 * fails with WSAEACCES ("An attempt was made to access a socket in a way
 * forbidden by its access permissions"), which the Docker daemon surfaces as
 * `ports are not available`, and the whole sandbox create returns 500.
 *
 * This script reads the live exclusion list, finds the widest gap inside the
 * candidate window, and writes a runtime config. It never mutates the tracked
 * config.toml: non-Windows hosts and failed detection keep the committed file.
 */
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

/** Candidate window. Must stay below the Windows ephemeral range (49152+). */
export const CANDIDATE_MIN = 40000;
export const CANDIDATE_MAX = 49000;
/** Below this many free ports, a busy project would exhaust the range. */
export const MIN_GAP_PORTS = 500;

/**
 * Parse `netsh interface ipv4 show excludedportrange protocol=tcp`.
 * Output is localized, so match the shape (two integers, optional `*` marker)
 * instead of any header text.
 */
export function parseExcludedRanges(text) {
  const ranges = [];
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const match = line.match(/^\s*(\d{2,5})\s+(\d{2,5})\s*\*?\s*$/u);
    if (!match) continue;
    const start = Number(match[1]);
    const end = Number(match[2]);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) continue;
    if (start < 1 || end < start || end > 65535) continue;
    ranges.push([start, end]);
  }
  return ranges;
}

/** Widest contiguous free gap inside [lo, hi], or null when nothing fits. */
export function pickWidestGap(ranges, lo = CANDIDATE_MIN, hi = CANDIDATE_MAX) {
  if (!(Number.isSafeInteger(lo) && Number.isSafeInteger(hi) && lo > 0 && hi >= lo)) return null;
  const blocked = ranges
    .filter(([start, end]) => end >= lo && start <= hi)
    .sort((a, b) => a[0] - b[0]);
  let cursor = lo;
  let best = null;
  for (const [start, end] of blocked) {
    const gapEnd = Math.min(start - 1, hi);
    if (gapEnd >= cursor) {
      const size = gapEnd - cursor + 1;
      if (!best || size > best.size) best = { min: cursor, max: gapEnd, size };
    }
    cursor = Math.max(cursor, end + 1);
    if (cursor > hi) break;
  }
  if (cursor <= hi) {
    const size = hi - cursor + 1;
    if (!best || size > best.size) best = { min: cursor, max: hi, size };
  }
  return best;
}

/** Replace both keys in place; the file stays a valid TOML with the same layout. */
export function rewritePortRange(toml, min, max) {
  const text = String(toml ?? "");
  if (!/^port_range_min\s*=/mu.test(text) || !/^port_range_max\s*=/mu.test(text)) {
    throw new Error("config.toml is missing port_range_min/port_range_max under [docker]");
  }
  return text
    .replace(/^port_range_min\s*=.*$/mu, `port_range_min = ${min}`)
    .replace(/^port_range_max\s*=.*$/mu, `port_range_max = ${max}`);
}

/** Read the live Windows exclusion list. Throws when netsh is unavailable. */
export function readWindowsExcludedRanges() {
  const output = execFileSync("netsh", ["interface", "ipv4", "show", "excludedportrange", "protocol=tcp"], {
    encoding: "utf8",
    windowsHide: true,
  });
  return parseExcludedRanges(output);
}

function main(argv) {
  const args = new Map();
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--") continue;
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) throw new Error(`missing value for --${key}`);
      args.set(key, value);
      index += 1;
    }
  }
  const source = args.get("config");
  const output = args.get("output");
  if (!source || !output) {
    throw new Error("usage: resolve-port-range.mjs --config <config.toml> --output <config.runtime.toml>");
  }
  if (process.platform !== "win32") {
    // Not our platform: leave the committed config in charge.
    process.stdout.write("[port-range] skipped: host is not win32\n");
    return 0;
  }
  const excluded = readWindowsExcludedRanges();
  const gap = pickWidestGap(excluded);
  if (!gap || gap.size < MIN_GAP_PORTS) {
    // Fail open on detection: a too-small range would break more than it fixes.
    process.stdout.write(
      `[port-range] skipped: widest gap ${gap ? `${gap.min}-${gap.max} (${gap.size})` : "none"}`
      + ` is below ${MIN_GAP_PORTS} ports; keeping committed config\n`,
    );
    return 0;
  }
  const rewritten = rewritePortRange(readFileSync(source, "utf8"), gap.min, gap.max);
  writeFileSync(output, rewritten, "utf8");
  process.stdout.write(
    `[port-range] ${gap.min}-${gap.max} (${gap.size} ports); excluded=${excluded.map(([a, b]) => `${a}-${b}`).join(",") || "none"}\n`,
  );
  return 0;
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (invokedDirectly) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    // Detection failure must not block a deploy; the committed config still applies.
    process.stderr.write(`[port-range] skipped: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 0;
  }
}
