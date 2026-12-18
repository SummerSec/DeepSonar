#!/usr/bin/env node
/**
 * Pick a host port range for the OpenSandbox egress sidecar that Windows will
 * actually let us bind (#349, #1473).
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
 *
 * Scope: the table belongs to the machine running `netsh`, which is the host
 * whose ports Docker binds. When the docker CLI in use talks to another host
 * (`DOCKER_HOST`, which takes priority over `DOCKER_CONTEXT`, or the active
 * `docker context show` context) the local table says nothing about that host,
 * so detection is skipped.
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

/** Candidate window. Must stay below the Windows ephemeral range (49152+). */
export const CANDIDATE_MIN = 40000;
export const CANDIDATE_MAX = 49000;
/** Below this many free ports, a busy project would exhaust the range. */
export const MIN_GAP_PORTS = 500;
/** netsh answers instantly; a hung call must not stall the deploy. */
export const NETSH_TIMEOUT_MS = 5000;

/**
 * Parse `netsh interface ipv4 show excludedportrange protocol=tcp`.
 * Output is localized, so match the shape (two integers, optional `*` marker)
 * instead of any header text.
 */
export function parseExcludedRanges(text) {
  const ranges = [];
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const match = line.match(/^\s*(\d{1,5})\s+(\d{1,5})\s*\*?\s*$/u);
    if (!match) continue;
    const start = Number(match[1]);
    const end = Number(match[2]);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) continue;
    if (start < 1 || end < start || end > 65535) continue;
    ranges.push([start, end]);
  }
  return ranges;
}

/**
 * A parsed table plus whether the text actually looked like one.
 *
 * An empty range list is a legitimate answer ("nothing is excluded"), but so
 * is a truncated command, a different tool on PATH, or a future netsh format.
 * Treating those as "nothing excluded" would emit the whole static window and
 * reintroduce #349 silently, so recognition is reported separately and the
 * caller falls back when it is false.
 */
export function parseExclusionTable(text) {
  const source = String(text ?? "");
  // Header wording is localized; the dashed separator plus the words that stay
  // stable across the zh/en tables are the reliable signal.
  const recognized = /-{3,}/u.test(source) && /(Port Exclusion|端口排除)/iu.test(source);
  return { recognized, ranges: parseExcludedRanges(source) };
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

/** Local daemons are reachable over a named pipe or a unix socket; anything else is another host. */
export const LOCAL_DOCKER_ENDPOINT_RE = /^(npipe|unix):\/\//iu;
/** `docker context show/inspect` answers instantly; a hung CLI must not stall the deploy. */
export const DOCKER_CLI_TIMEOUT_MS = 5000;

function runDockerCli(args, timeoutMs = DOCKER_CLI_TIMEOUT_MS) {
  return execFileSync("docker", args, {
    encoding: "utf8",
    windowsHide: true,
    timeout: timeoutMs,
    killSignal: "SIGKILL",
  });
}

/** `--format '{{json .Endpoints.docker.Host}}'` prints a JSON string; tolerate raw text too. */
export function parseDockerEndpoint(text) {
  const raw = String(text ?? "").trim();
  if (!raw) return "";
  try {
    const parsed = JSON.parse(raw);
    return typeof parsed === "string" ? parsed.trim() : "";
  } catch {
    return raw.replace(/^"|"$/gu, "").trim();
  }
}

/** Write via a sibling temp file + rename so readers never observe a half-written TOML. */
export function writeFileAtomic(targetPath, content) {
  const tempPath = path.join(
    path.dirname(targetPath),
    `.${path.basename(targetPath)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
  );
  try {
    writeFileSync(tempPath, content, "utf8");
    renameSync(tempPath, targetPath);
  } catch (error) {
    try {
      rmSync(tempPath, { force: true });
    } catch {
      // Preserve the original write/rename failure.
    }
    throw error;
  }
}

/**
 * The endpoint the deploy's docker CLI actually talks to.
 *
 * Follows Docker CLI precedence: `DOCKER_HOST` overrides `DOCKER_CONTEXT`,
 * which overrides the active context reported by `docker context show`.
 * An empty `docker context show` output fails closed instead of assuming local.
 */
export function effectiveDockerEndpoint(env = process.env, deps = {}) {
  const host = String(env.DOCKER_HOST ?? "").trim();
  if (host) return host;
  const run = deps.run ?? runDockerCli;
  const selected = String(env.DOCKER_CONTEXT ?? "").trim();
  if (selected) {
    if (selected === "default") return "";
    return requireContextEndpoint(selected, run);
  }
  const current = String(run(["context", "show"]) ?? "").trim();
  if (!current) throw new Error("docker context show did not report a context");
  if (current === "default") return "";
  return requireContextEndpoint(current, run);
}

/** A named context we cannot read is not evidence of a local daemon: fail closed. */
function requireContextEndpoint(context, run) {
  const endpoint = parseDockerEndpoint(run(["context", "inspect", context, "--format", "{{json .Endpoints.docker.Host}}"]));
  if (!endpoint) throw new Error(`docker context ${context} did not report an endpoint`);
  return endpoint;
}

/**
 * A remote daemon binds on its own host; the local table is not evidence.
 * An endpoint we cannot resolve counts as remote: skipping detection keeps the
 * committed config, running netsh would apply this machine's table to another.
 */
export function targetsRemoteDockerHost(env = process.env, deps = {}) {
  let endpoint;
  try {
    endpoint = effectiveDockerEndpoint(env, deps);
  } catch {
    return true;
  }
  if (!endpoint) return false;
  return !LOCAL_DOCKER_ENDPOINT_RE.test(endpoint);
}

/** netsh may write the local Windows code page when its output is redirected. */
export function parseWindowsExclusionOutput(bytes) {
  const table = parseExclusionTable(bytes.toString("utf8"));
  if (table.recognized) return table;
  return parseExclusionTable(new TextDecoder("gbk").decode(bytes));
}

/** Read the live Windows exclusion list. Throws when netsh is unavailable. */
export function readWindowsExcludedRanges(timeoutMs = NETSH_TIMEOUT_MS) {
  const output = execFileSync("netsh", ["interface", "ipv4", "show", "excludedportrange", "protocol=tcp"], {
    windowsHide: true,
    timeout: timeoutMs,
    killSignal: "SIGKILL",
  });
  return parseWindowsExclusionOutput(output);
}

/** 只做判定，不写文件：给上层（apply-port-range）决定写到哪里。 */
export function decidePortRange(input) {
  const { platform = process.platform, env = process.env, readRanges, dockerRun } = input;
  if (platform !== "win32") return { status: "skipped", reason: "host is not win32" };
  if (targetsRemoteDockerHost(env, { run: dockerRun })) {
    return { status: "skipped", reason: "the docker endpoint in use is not this host, so its port table is not evidence" };
  }
  let table;
  try {
    table = readRanges ? readRanges() : readWindowsExcludedRanges();
  } catch (error) {
    return { status: "skipped", reason: `netsh failed: ${error instanceof Error ? error.message : String(error)}` };
  }
  if (!table || table.recognized !== true) {
    return { status: "skipped", reason: "netsh output was not a recognizable exclusion table" };
  }
  const gap = pickWidestGap(table.ranges);
  if (!gap || gap.size < MIN_GAP_PORTS) {
    return {
      status: "skipped",
      reason: `widest gap ${gap ? `${gap.min}-${gap.max} (${gap.size})` : "none"} is below ${MIN_GAP_PORTS} ports`,
    };
  }
  return { status: "decided", gap, excluded: table.ranges };
}

/**
 * Decide and (optionally) write the runtime config.
 *
 * Injected dependencies keep the deploy-entry tests honest: they can prove a
 * timeout, an unrecognized table and a missing gap all fall back without
 * touching the committed file.
 */
export function resolveRuntimeConfig(input) {
  const { configPath, outputPath } = input;
  const decision = decidePortRange(input);
  if (decision.status !== "decided") return decision;
  const { gap, excluded } = decision;
  const rewritten = rewritePortRange(readFileSync(configPath, "utf8"), gap.min, gap.max);
  writeFileAtomic(outputPath, rewritten);
  return { status: "written", gap, excluded };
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
  const configPath = args.get("config");
  const outputPath = args.get("output");
  if (!configPath || !outputPath) {
    throw new Error("usage: resolve-port-range.mjs --config <config.toml> --output <config.runtime.toml>");
  }
  const result = resolveRuntimeConfig({ configPath, outputPath });
  if (result.status === "written") {
    process.stdout.write(
      `[port-range] ${result.gap.min}-${result.gap.max} (${result.gap.size} ports);`
      + ` excluded=${result.excluded.map(([a, b]) => `${a}-${b}`).join(",") || "none"}\n`,
    );
  } else {
    process.stdout.write(`[port-range] skipped: ${result.reason}; keeping committed config\n`);
  }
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
