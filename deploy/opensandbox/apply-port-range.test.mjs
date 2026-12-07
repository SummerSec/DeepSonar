// #1474 评审：新端口范围要「安全应用」并能证明运行中的容器真的用了它。
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { currentConfigMountSource, preparePortRange, rangeConfigPath, verifyAppliedPortRange } from "./apply-port-range.mjs";
import { CANDIDATE_MAX, parseExclusionTable } from "./resolve-port-range.mjs";

const OBSERVED = parseExclusionTable([
  "Protocol tcp Port Exclusion Ranges",
  "----------    --------",
  "     40100       43492",
].join("\n"));
const CONFIG = [
  "[docker]",
  "# keep me",
  "port_range_min = 40000",
  "port_range_max = 49000",
].join("\n");

function withDir(body) {
  const dir = mkdtempSync(join(tmpdir(), "ds-apply-range-"));
  const configPath = join(dir, "config.toml");
  writeFileSync(configPath, CONFIG, "utf8");
  try {
    return body({ dir, configPath });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const decided = (overrides = {}) => ({
  platform: "win32",
  env: {},
  readRanges: () => OBSERVED,
  dockerRun: (args) => (args[1] === "show" ? "default" : ""),
  ...overrides,
});

/** 运行中容器的挂载：destination=source，一行一个。 */
const mountedAt = (source) => `/etc/opensandbox/config.toml=${source}\n`;

test("忙时保留的是运行中容器实际挂载的配置，不是目录里排序最靠后的历史文件", () => {
  const source = "/srv/deploy/opensandbox/config.runtime-43000-49000.toml";
  const run = (args) => {
    if (args[0] === "inspect") return mountedAt(source);
    if (args.includes("psql")) return "1\n";
    return "";
  };
  assert.deepEqual(currentConfigMountSource(run), { state: "mounted", source });
  // 磁盘上另有一份「排序更靠后」的历史文件：不能拿它当保留路径。
  const dir = mkdtempSync(join(tmpdir(), "ds-apply-range-"));
  try {
    writeFileSync(join(dir, "config.runtime-45000-49000.toml"), CONFIG, "utf8");
    const result = preparePortRange({ ...decided(), configPath: join(dir, "config.toml"), outputDir: dir, run });
    assert.equal(result.status, "skipped");
    assert.equal(result.retained, source, "忙时保留运行中容器挂的这份");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("容器不存在视为本机没有运行中的 OpenSandbox，读不到挂载时放弃本轮", () => {
  assert.deepEqual(currentConfigMountSource(() => { throw new Error("Error: No such object: deepsonar-opensandbox"); }), { state: "absent" });
  assert.equal(currentConfigMountSource(() => "")?.state, "unknown", "空输出不能当成没有挂载");
  assert.equal(currentConfigMountSource(() => { throw new Error("Cannot connect to the Docker daemon"); }).state, "unknown");
});

test("读不到运行中容器的挂载时整轮跳过，不写新文件", () => {
  withDir(({ dir, configPath }) => {
    const run = (args) => {
      if (args[0] === "inspect") throw new Error("Cannot connect to the Docker daemon");
      if (args.includes("psql")) return "0\n";
      return "";
    };
    const result = preparePortRange({ ...decided(), configPath, outputDir: dir, run });
    assert.equal(result.status, "skipped");
    assert.match(result.reason, /不触碰 OpenSandbox/u);
    assert.equal(existsSync(rangeConfigPath(dir, 43493, CANDIDATE_MAX)), false);
  });
});

test("没有沙箱在用时写到带范围的文件名，Compose 才会重建", () => {
  withDir(({ dir, configPath }) => {
    const written = [];
    const run = (args) => {
      if (args[0] === "inspect") return mountedAt(join(dir, "config.runtime-44000-45000.toml"));
      if (args.includes("psql")) return "0\n";
      written.push(args);
      return "";
    };
    const result = preparePortRange({ ...decided(), configPath, outputDir: dir, run });
    assert.equal(result.status, "written");
    assert.equal(result.min, 43493, "范围取自实测空隙（40100-43492 段之后的空隙）");
    assert.equal(result.path, rangeConfigPath(dir, result.min, result.max));
    assert.ok(existsSync(result.path));
    const text = readFileSync(result.path, "utf8");
    assert.match(text, new RegExp(`^port_range_min = ${result.min}$`, "mu"));
    assert.match(text, new RegExp(`^port_range_max = ${result.max}$`, "mu"));
    assert.match(text, /# keep me/u, "注释必须保留");
    assert.equal(result.max, CANDIDATE_MAX);
  });
});

test("有沙箱在用时拒绝改范围，保持现状", () => {
  withDir(({ dir, configPath }) => {
    const run = (args) => (args[0] === "inspect"
      ? mountedAt(join(dir, "config.runtime-44000-45000.toml"))
      : (args.includes("psql") ? "3\n" : ""));
    const result = preparePortRange({ ...decided(), configPath, outputDir: dir, run });
    assert.equal(result.status, "skipped");
    assert.match(result.reason, /3 个沙箱/u);
    assert.equal(readFileSync(configPath, "utf8"), CONFIG, "已提交的配置不被改写");
    assert.equal(existsSync(rangeConfigPath(dir, 43493, CANDIDATE_MAX)), false, "不预先生成带范围的文件");
  });
});

test("查不出沙箱数量时不猜，直接跳过", () => {
  withDir(({ dir, configPath }) => {
    const run = () => { throw new Error("postgres unavailable"); };
    const result = preparePortRange({ ...decided(), configPath, outputDir: dir, run });
    assert.equal(result.status, "skipped");
    assert.match(result.reason, /无法确认/u);
  });
});

test("非 Windows 或无法判定宿主时同样跳过", () => {
  withDir(({ dir, configPath }) => {
    const linux = preparePortRange({ ...decided({ platform: "linux" }), configPath, outputDir: dir, run: () => "0\n" });
    assert.equal(linux.status, "skipped");
    const remote = preparePortRange({
      ...decided({ env: { DOCKER_HOST: "tcp://10.0.0.5:2375" } }),
      configPath, outputDir: dir, run: () => "0\n",
    });
    assert.equal(remote.status, "skipped");
  });
});

test("verify 只有在容器真的挂载并读到新范围时才通过", () => {
  const mountsOk = (args) => (args[0] === "inspect"
    ? "/srv/deploy/opensandbox/config.runtime-43493-49000.toml "
    : "[docker]\nport_range_min = 43493\nport_range_max = 49000\n");
  const ok = verifyAppliedPortRange({ expectedPath: "/srv/deploy/opensandbox/config.runtime-43493-49000.toml", min: 43493, max: 49000, run: mountsOk });
  assert.equal(ok.ok, true);

  const wrongMount = verifyAppliedPortRange({
    expectedPath: "/srv/deploy/opensandbox/config.runtime-43493-49000.toml", min: 43493, max: 49000,
    run: (args) => (args[0] === "inspect" ? "/srv/deploy/opensandbox/config.toml " : ""),
  });
  assert.equal(wrongMount.ok, false, "还挂旧文件就是没生效");

  const staleInside = verifyAppliedPortRange({
    expectedPath: "/srv/deploy/opensandbox/config.runtime-43493-49000.toml", min: 43493, max: 49000,
    run: (args) => (args[0] === "inspect"
      ? "/srv/deploy/opensandbox/config.runtime-43493-49000.toml "
      : "[docker]\nport_range_min = 40000\nport_range_max = 49000\n"),
  });
  assert.equal(staleInside.ok, false, "容器里还是旧范围就不算应用");
  assert.match(staleInside.reason, /40000-49000/u);
});
test("忙时跳过也要保留运行中容器的挂载，挂载源不能回落默认 config.toml", () => {
  withDir(({ dir, configPath }) => {
    const previous = rangeConfigPath(dir, 44000, 45000);
    writeFileSync(previous, CONFIG, "utf8");
    const result = preparePortRange({
      ...decided(), configPath, outputDir: dir,
      run: (args) => (args[0] === "inspect" ? mountedAt(previous) : (args.includes("psql") ? "2\n" : "")),
    });
    assert.equal(result.status, "skipped");
    assert.equal(result.retained, previous, "保留容器实际挂着的那份");
    assert.equal(existsSync(rangeConfigPath(dir, 43493, CANDIDATE_MAX)), false, "本轮不生成新范围文件");
  });
});
