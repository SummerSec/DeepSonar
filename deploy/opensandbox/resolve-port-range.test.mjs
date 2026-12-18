// #349 follow-up: the Windows exclusion list moves on every boot, so the
// egress sidecar port range has to be derived at deploy time instead of being
// frozen in config.toml. These cases pin the parsing, the gap math, and — per
// review — every fallback that must leave the committed config alone.
import assert from "node:assert/strict";
import test from "node:test";
import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CANDIDATE_MAX,
  CANDIDATE_MIN,
  LINUX_IPV6_DISABLE_SYSCTL_PATHS,
  LINUX_PROC_IPV4_DIR,
  MIN_GAP_PORTS,
  NETSH_TIMEOUT_MS,
  decideLinuxIpv6Config,
  parseEgressDisableIpv6,
  parseExcludedRanges,
  parseExclusionTable,
  parseWindowsExclusionOutput,
  pickWidestGap,
  resolveRuntimeConfig,
  rewriteEgressDisableIpv6,
  rewritePortRange,
  targetsRemoteDockerHost,
} from "./resolve-port-range.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const sourceConfig = join(here, "config.toml");

const CHINESE_TABLE = [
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

const ENGLISH_TABLE = [
  "Protocol tcp Port Exclusion Ranges",
  "",
  "Start Port    End Port",
  "----------    --------",
  "     42993       43092",
  "",
].join("\n");

/** Every entry that broke a deploy, plus the current host layout. */
const OBSERVED_RANGES = [[1462, 1462], [31061, 31160], [31161, 31260], [42993, 43092], [43093, 43192],
  [43193, 43292], [43293, 43392], [43393, 43492], [49764, 49863], [49864, 49963],
  [50000, 50059], [50060, 50159], [50160, 50259], [50260, 50359]];

function withTempConfig(run) {
  const dir = mkdtempSync(join(tmpdir(), "port-range-"));
  const configPath = join(dir, "config.toml");
  const outputPath = join(dir, "config.runtime.toml");
  copyFileSync(sourceConfig, configPath);
  try {
    return run({ dir, configPath, outputPath });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("parses the localized netsh table by shape, not by header text", () => {
  assert.deepEqual(parseExcludedRanges(CHINESE_TABLE), [[1462, 1462], [31061, 31160], [50000, 50059]]);
  assert.deepEqual(parseExcludedRanges(ENGLISH_TABLE), [[42993, 43092]]);
  assert.deepEqual(parseExcludedRanges(" 1   40010  *"), [[1, 40010]]);
});

test("ignores header rows, separators and malformed bounds", () => {
  const junk = [
    "Start Port    End Port",
    "----------    --------",
    "     1        0",
    "     70000    70001",
    "     abc      def",
    "     40000    40010",
  ].join("\n");
  assert.deepEqual(parseExcludedRanges(junk), [[40000, 40010]]);
});

test("recognizes real tables in both languages", () => {
  assert.equal(parseExclusionTable(CHINESE_TABLE).recognized, true);
  assert.equal(parseExclusionTable(ENGLISH_TABLE).recognized, true);
});

test("redirected Chinese Windows netsh output retains excluded ranges", () => {
  // CP936 bytes for 端口排除范围, followed by the same numeric table as the UTF-8 fixture.
  const bytes = Buffer.concat([Buffer.from("b6cbbfdac5c5b3fdb7b6cea7", "hex"),
    Buffer.from("\r\n----------    --------\r\n     40100       43492\r\n")]);
  assert.deepEqual(parseWindowsExclusionOutput(bytes), { recognized: true, ranges: [[40100, 43492]] });
  assert.equal(parseWindowsExclusionOutput(Buffer.from("unrecognized")).recognized, false);
});

test("an empty but valid table is recognized as 'nothing excluded'", () => {
  const empty = ["Protocol tcp Port Exclusion Ranges", "", "Start Port    End Port", "----------    --------", ""].join("\n");
  const table = parseExclusionTable(empty);
  assert.equal(table.recognized, true);
  assert.deepEqual(table.ranges, []);
});

test("garbage output is NOT read as 'nothing excluded'", () => {
  // A missing binary, a truncated call or a future format must not silently
  // become the full static window.
  for (const junk of ["", "netsh: command not found", "Access is denied.", "some unrelated text\n42"]) {
    assert.equal(parseExclusionTable(junk).recognized, false, JSON.stringify(junk));
  }
});

test("picks the widest free gap inside the candidate window", () => {
  const gap = pickWidestGap(OBSERVED_RANGES);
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
  assert.deepEqual(pickWidestGap([[42001, 44999], [45501, 49000]]),
    { min: 40000, max: 42000, size: 2001 });
});

test("rewrites only the two keys and keeps every comment", () => {
  const source = readFileSync(sourceConfig, "utf8");
  const rewritten = rewritePortRange(source, 43493, 49000);
  assert.match(rewritten, /^port_range_min = 43493$/mu);
  assert.match(rewritten, /^port_range_max = 49000$/mu);
  const strip = (text) => text.split(/\r?\n/)
    .filter((line) => !/^port_range_(min|max)\s*=/u.test(line)).join("\n");
  assert.equal(strip(rewritten), strip(source));
});

test("a config without the keys is rejected instead of silently patched", () => {
  assert.throws(() => rewritePortRange("[docker]\nhost_ip = \"host.docker.internal\"\n", 1, 2),
    /missing port_range_min\/port_range_max/u);
});

// Fake docker CLI: `context show` answers with the active context, `context inspect`
// answers with that context's endpoint. Keeps the unit tests off a real daemon.
const localContext = () => ({ run: (args) => (args[1] === "show" ? "desktop-linux\n" : '"npipe:////./pipe/dockerDesktopLinuxEngine"') });
const remoteContext = (endpoint) => ({
  run: (args) => (args[1] === "show" ? "remote-ssh\n" : JSON.stringify(endpoint)),
});
const defaultContext = () => ({ run: (args) => (args[1] === "show" ? "default\n" : "") });

test("remote DOCKER_HOST is not our port table", () => {
  assert.equal(targetsRemoteDockerHost({}, defaultContext()), false);
  assert.equal(targetsRemoteDockerHost({ DOCKER_HOST: "npipe:////./pipe/docker_engine" }, defaultContext()), false);
  assert.equal(targetsRemoteDockerHost({ DOCKER_HOST: "unix:///var/run/docker.sock" }, defaultContext()), false);
  assert.equal(targetsRemoteDockerHost({ DOCKER_HOST: "tcp://10.0.0.5:2375" }, defaultContext()), true);
});

test("a local context resolves to this host's pipe and keeps the table", () => {
  assert.equal(targetsRemoteDockerHost({}, localContext()), false);
});

test("a selected remote context without DOCKER_HOST is not our port table", () => {
  assert.equal(targetsRemoteDockerHost({}, remoteContext("ssh://deploy@10.0.0.9")), true);
  assert.equal(targetsRemoteDockerHost({}, remoteContext("tcp://10.0.0.5:2375")), true);
});

test("DOCKER_HOST wins over DOCKER_CONTEXT, and DOCKER_CONTEXT wins over context show", () => {
  // DOCKER_HOST 远程 + DOCKER_CONTEXT 本机同时设置时必须判为远程。
  assert.equal(
    targetsRemoteDockerHost({ DOCKER_HOST: "tcp://10.0.0.5:2375", DOCKER_CONTEXT: "desktop-linux" }, localContext()),
    true,
  );
  assert.equal(
    targetsRemoteDockerHost({ DOCKER_HOST: "ssh://deploy@10.0.0.9", DOCKER_CONTEXT: "default" }, defaultContext()),
    true,
  );
  // DOCKER_HOST 本机覆盖远程 DOCKER_CONTEXT。
  assert.equal(
    targetsRemoteDockerHost(
      { DOCKER_HOST: "npipe:////./pipe/docker_engine", DOCKER_CONTEXT: "remote-ssh" },
      remoteContext("ssh://deploy@10.0.0.9"),
    ),
    false,
  );
  // 未设 DOCKER_HOST 时，DOCKER_CONTEXT 覆盖 docker context show。
  assert.equal(
    targetsRemoteDockerHost({ DOCKER_CONTEXT: "default" }, remoteContext("ssh://deploy@10.0.0.9")),
    false,
  );
  assert.equal(
    targetsRemoteDockerHost({ DOCKER_CONTEXT: "remote-ssh" }, remoteContext("ssh://deploy@10.0.0.9")),
    true,
  );
  assert.equal(
    targetsRemoteDockerHost({ DOCKER_CONTEXT: "desktop-linux" }, localContext()),
    false,
  );
});

test("an unresolvable endpoint or empty context show is treated as remote instead of guessing", () => {
  assert.equal(targetsRemoteDockerHost({}, { run: () => { throw new Error("spawn docker ENOENT"); } }), true);
  // docker context show 返回空输出时 fail-closed 判为远程。
  assert.equal(targetsRemoteDockerHost({}, { run: () => "" }), true);
  assert.equal(targetsRemoteDockerHost({}, { run: () => "   \n" }), true);
  // 选中的 context 答不上端点时也不许当成本机。
  assert.equal(targetsRemoteDockerHost({ DOCKER_CONTEXT: "remote-ssh" }, { run: () => "" }), true);
  assert.equal(targetsRemoteDockerHost({}, { run: (args) => (args[1] === "show" ? "remote-ssh\n" : "not json") }), true);
});

test("non-Windows hosts are skipped and never write", () => {
  withTempConfig(({ configPath, outputPath }) => {
    const result = resolveRuntimeConfig({ configPath, outputPath, platform: "linux" });
    assert.equal(result.status, "skipped");
    assert.equal(existsSync(outputPath), false);
  });
});

test("a hung netsh falls back instead of stalling the deploy", () => {
  withTempConfig(({ configPath, outputPath }) => {
    const result = resolveRuntimeConfig({
      configPath, outputPath, platform: "win32", env: {}, dockerRun: defaultContext().run,
      readRanges: () => { throw new Error(`spawnSync netsh ETIMEDOUT after ${NETSH_TIMEOUT_MS}ms`); },
    });
    assert.equal(result.status, "skipped");
    assert.match(result.reason, /ETIMEDOUT/u);
    assert.equal(existsSync(outputPath), false);
  });
});

test("an unrecognized table falls back instead of emitting the static window", () => {
  withTempConfig(({ configPath, outputPath }) => {
    const result = resolveRuntimeConfig({
      configPath, outputPath, platform: "win32", env: {}, dockerRun: defaultContext().run,
      readRanges: () => parseExclusionTable("Access is denied."),
    });
    assert.equal(result.status, "skipped");
    assert.match(result.reason, /not a recognizable exclusion table/u);
    assert.equal(existsSync(outputPath), false);
  });
});

test("a gap below the floor falls back rather than shipping a tiny range", () => {
  withTempConfig(({ configPath, outputPath }) => {
    const result = resolveRuntimeConfig({
      configPath, outputPath, platform: "win32", env: {}, dockerRun: defaultContext().run,
      // Leaves only 100 free ports inside the window.
      readRanges: () => parseExclusionTable(
        ["Protocol tcp Port Exclusion Ranges", "----------    --------", "     40100       49000"].join("\n")),
    });
    assert.equal(result.status, "skipped");
    assert.match(result.reason, new RegExp(`below ${MIN_GAP_PORTS}`, "u"));
    assert.equal(existsSync(outputPath), false);
  });
});

test("a remote daemon is skipped even on win32", () => {
  withTempConfig(({ configPath, outputPath }) => {
    const result = resolveRuntimeConfig({
      configPath, outputPath, platform: "win32", env: { DOCKER_HOST: "tcp://10.0.0.5:2375" },
      readRanges: () => ({ recognized: true, ranges: OBSERVED_RANGES }), dockerRun: defaultContext().run,
    });
    assert.equal(result.status, "skipped");
    assert.match(result.reason, /not this host/u);
    assert.equal(existsSync(outputPath), false);
  });
});

test("a recognized table with a usable gap writes the runtime config", () => {
  withTempConfig(({ dir, configPath, outputPath }) => {
    const result = resolveRuntimeConfig({
      configPath, outputPath, platform: "win32", env: {}, dockerRun: defaultContext().run,
      readRanges: () => ({ recognized: true, ranges: OBSERVED_RANGES }),
    });
    assert.equal(result.status, "written");
    assert.deepEqual(result.gap, { min: 43493, max: CANDIDATE_MAX, size: CANDIDATE_MAX - 43493 + 1 });
    const written = readFileSync(outputPath, "utf8");
    assert.match(written, /^port_range_min = 43493$/mu);
    assert.match(written, /^port_range_max = 49000$/mu);
    // The committed file is never touched.
    assert.match(readFileSync(configPath, "utf8"), /^port_range_min = 40000$/mu);
    assert.deepEqual(readdirSync(dir).filter((name) => name.endsWith(".tmp")), []);
  });
});

test("CRLF 与行尾空格/注释的 port_range 行也能匹配", () => {
  const crlf = "[docker]\r\nport_range_min = 43493\r\nport_range_max = 49000\r\n";
  const spaces = "[docker]\r\nport_range_min =  43493\r\nport_range_max = 49000\r\n";
  const comments = "[docker]\r\nport_range_min = 43493 # measured\r\nport_range_max = 49000\r\n";
  assert.doesNotThrow(() => rewritePortRange(crlf, 43493, 49000));
  assert.doesNotThrow(() => rewritePortRange(spaces, 43493, 49000));
  assert.doesNotThrow(() => rewritePortRange(comments, 43493, 49000));
  assert.ok(rewritePortRange(crlf, 43493, 49000).includes("port_range_min = 43493"));
});

test("#1691 rewriteEgressDisableIpv6 只改写 [egress] 节并保留注释与 CRLF", () => {
  const sample = [
    "[docker]",
    "disable_ipv6 = true # unrelated section",
    "[egress]",
    'image = "ghcr.io/summersec/deepsonar-egress@sha256:abc"',
    "disable_ipv6 = true  # keep comment",
    "[storage]",
    "allowed_host_paths = []",
  ].join("\r\n");
  assert.equal(parseEgressDisableIpv6(sample), true);
  const rewritten = rewriteEgressDisableIpv6(sample, false);
  assert.equal(parseEgressDisableIpv6(rewritten), false);
  assert.ok(rewritten.includes("[docker]\r\ndisable_ipv6 = true # unrelated section"));
  assert.ok(rewritten.includes("disable_ipv6 = false  # keep comment"));
  assert.throws(() => rewriteEgressDisableIpv6("[docker]\ndisable_ipv6 = true\n", false), /missing disable_ipv6 under \[egress\]/);
  assert.throws(
    () => rewriteEgressDisableIpv6("[egress]\ndisable_ipv6 = true\ndisable_ipv6 = false\n", false),
    /duplicate disable_ipv6/,
  );
});

test("#1691 decideLinuxIpv6Config 仅在本机纯 IPv4 Linux 核缺 IPv6 sysctl 时关闭 disable_ipv6，其余 fail closed", () => {
  const ipv4Only = decideLinuxIpv6Config({
    platform: "linux",
    env: {},
    dockerRun: defaultContext().run,
    probePath: (p) => (p === LINUX_PROC_IPV4_DIR ? "present" : "missing"),
  });
  assert.equal(ipv4Only.status, "decided");
  assert.equal(ipv4Only.disableIpv6, false);
  assert.deepEqual(ipv4Only.missingPaths, [...LINUX_IPV6_DISABLE_SYSCTL_PATHS]);

  // 只要三个 IPv6 sysctl 路径全部存在，双栈宿主保持 disable_ipv6 = true。
  const dualStack = decideLinuxIpv6Config({
    platform: "linux",
    env: {},
    dockerRun: defaultContext().run,
    probePath: () => "present",
  });
  assert.equal(dualStack.status, "skipped");
  assert.match(dualStack.reason, /keeping disable_ipv6 = true/u);

  // /proc/sys/net/ipv4 不可用或权限错误（EACCES）必须 fail closed。
  const noProc = decideLinuxIpv6Config({
    platform: "linux",
    env: {},
    dockerRun: defaultContext().run,
    probePath: () => "missing",
  });
  assert.equal(noProc.status, "skipped");
  assert.match(noProc.reason, /ipv4 is unavailable/u);

  const eacces = decideLinuxIpv6Config({
    platform: "linux",
    env: {},
    dockerRun: defaultContext().run,
    probePath: (p) => (p === LINUX_PROC_IPV4_DIR ? "present" : "error"),
  });
  assert.equal(eacces.status, "skipped");
  assert.match(eacces.reason, /cannot inspect IPv6 sysctl/u);

  // 远程 Docker 守护进程和非 Linux 宿主跳过。
  const remote = decideLinuxIpv6Config({
    platform: "linux",
    env: { DOCKER_HOST: "tcp://10.0.0.5:2375" },
    dockerRun: defaultContext().run,
    probePath: (p) => (p === LINUX_PROC_IPV4_DIR ? "present" : "missing"),
  });
  assert.equal(remote.status, "skipped");
  assert.match(remote.reason, /not this host/u);

  const nonLinux = decideLinuxIpv6Config({
    platform: "darwin",
    env: {},
    dockerRun: defaultContext().run,
    probePath: (p) => (p === LINUX_PROC_IPV4_DIR ? "present" : "missing"),
  });
  assert.equal(nonLinux.status, "skipped");
});
