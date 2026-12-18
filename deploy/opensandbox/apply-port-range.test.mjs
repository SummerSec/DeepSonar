// #1474 评审：新端口范围要「安全应用」并能证明运行中的容器真的用了它。
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { currentConfigMountSource, ipv4ConfigPath, preparePortRange, rangeConfigPath, verifyAppliedPortRange } from "./apply-port-range.mjs";
import { CANDIDATE_MAX, LINUX_PROC_IPV4_DIR, parseEgressDisableIpv6, parseExclusionTable } from "./resolve-port-range.mjs";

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
  "",
  "[egress]",
  'image = "ghcr.io/summersec/deepsonar-egress@sha256:abc"',
  'mode = "dns"',
  "disable_ipv6 = true",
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
  dockerRun: (args) => (args[1] === "show" ? "default\n" : ""),
  ...overrides,
});

const isContainerInspect = (args) => args[0] === "container" && args[1] === "inspect";

/** 运行中容器的挂载：destination=source，一行一个。 */
const mountedAt = (source) => `/etc/opensandbox/config.toml=${source}\n`;

test("已有容器保留实际挂载的配置，不是目录里排序最靠后的历史文件", () => {
  const source = "/srv/deploy/opensandbox/config.runtime-43000-49000.toml";
  const run = (args) => (isContainerInspect(args) ? mountedAt(source) : "");
  assert.deepEqual(currentConfigMountSource(run), { state: "mounted", source });
  // 磁盘上另有一份「排序更靠后」的历史文件：不能拿它当保留路径。
  const dir = mkdtempSync(join(tmpdir(), "ds-apply-range-"));
  try {
    writeFileSync(join(dir, "config.runtime-45000-49000.toml"), CONFIG, "utf8");
    const result = preparePortRange({ ...decided(), configPath: join(dir, "config.toml"), outputDir: dir, run });
    assert.equal(result.status, "skipped");
    assert.equal(result.retained, source, "保留运行中容器挂的这份");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the live mount is retained even if a lease query would momentarily return zero", () => {
  withDir(({ dir, configPath }) => {
    let inspections = 0;
    const result = preparePortRange({ ...decided(), configPath, outputDir: dir, container: "custom-server",
      run: (args) => {
        assert.deepEqual(args.slice(0, 2), ["container", "inspect"]);
        assert.equal(args.at(-1), "custom-server");
        inspections++;
        return mountedAt("/run/desktop/mnt/host/c/existing path/config.toml");
      } });
    assert.equal(result.retained, "C:\\existing path\\config.toml");
    assert.equal(inspections, 1);
    assert.equal(existsSync(rangeConfigPath(dir, 43493, CANDIDATE_MAX)), false);

    const hostMnt = preparePortRange({ ...decided(), configPath, outputDir: dir, container: "custom-server",
      run: (args) => {
        assert.deepEqual(args.slice(0, 2), ["container", "inspect"]);
        return mountedAt("/host_mnt/d/deploy//opensandbox/../opensandbox/config.toml");
      } });
    assert.equal(hostMnt.retained, "D:\\deploy\\opensandbox\\config.toml");
  });
});

test("容器不存在视为本机没有运行中的 OpenSandbox，读不到挂载时放弃本轮", () => {
  for (const text of [
    "Error: No such object: deepsonar-opensandbox",
    "Error: No such container: deepsonar-opensandbox",
    "Error response from daemon: No such container: deepsonar-opensandbox",
    "Error response from daemon: No such object: deepsonar-opensandbox",
  ]) {
    assert.deepEqual(currentConfigMountSource(() => { throw new Error(text); }), { state: "absent" }, text);
  }
  const warnedAbsent = Object.assign(new Error("Command failed"), {
    stderr: "Warning: DOCKER_HOST is set; ignoring active context\r\nError response from daemon: No such object: deepsonar-opensandbox\r\n",
  });
  assert.deepEqual(currentConfigMountSource(() => { throw warnedAbsent; }), { state: "absent" });
  const multiLine = Object.assign(new Error("Command failed"), {
    stderr: "Cannot connect to the Docker daemon\nError: No such object: deepsonar-opensandbox\n",
  });
  assert.equal(currentConfigMountSource(() => { throw multiLine; }).state, "unknown");
  assert.equal(currentConfigMountSource(() => { throw new Error("Error: No such object: other-container"); }).state, "unknown");
  assert.equal(currentConfigMountSource(() => "")?.state, "unknown", "空输出不能当成没有挂载");
  assert.equal(currentConfigMountSource(() => { throw new Error("Cannot connect to the Docker daemon"); }).state, "unknown");
});

test("读不到运行中容器的挂载时停止本轮部署，不写新文件", () => {
  withDir(({ dir, configPath }) => {
    const run = (args) => {
      if (isContainerInspect(args)) throw new Error("Cannot connect to the Docker daemon");
      return "";
    };
    assert.throws(() => preparePortRange({ ...decided(), configPath, outputDir: dir, run }), /已停止本轮部署/u);
    assert.equal(existsSync(rangeConfigPath(dir, 43493, CANDIDATE_MAX)), false);
  });
});

test("首次安装无需运行中的数据库即可写入实测范围", () => {
  withDir(({ dir, configPath }) => {
    const calls = [];
    const run = (args) => {
      if (isContainerInspect(args)) throw new Error("Error: No such object: deepsonar-opensandbox");
      calls.push(args);
      return "";
    };
    const result = preparePortRange({ ...decided(), configPath, outputDir: dir, run });
    assert.deepEqual(calls, [["ps", "--all", "--filter", "label=com.docker.compose.project=deepsonar",
      "--filter", "label=com.docker.compose.service=opensandbox", "--format", "{{.ID}}"]]);
    assert.equal(result.status, "written");
    assert.equal(result.min, 43493, "范围取自实测空隙（40100-43492 段之后的空隙）");
    assert.equal(result.path, rangeConfigPath(dir, result.min, result.max));
    assert.ok(existsSync(result.path));
    const text = readFileSync(result.path, "utf8");
    assert.match(text, new RegExp(`^port_range_min = ${result.min}$`, "mu"));
    assert.match(text, new RegExp(`^port_range_max = ${result.max}$`, "mu"));
    assert.match(text, /# keep me/u, "注释必须保留");
    assert.equal(result.max, CANDIDATE_MAX);
    assert.deepEqual(readdirSync(dir).filter((name) => name.endsWith(".tmp")), []);
  });
});

test("已有容器挂载时拒绝改范围，保持现状", () => {
  withDir(({ dir, configPath }) => {
    const run = (args) => (isContainerInspect(args)
      ? mountedAt(join(dir, "config.runtime-44000-45000.toml"))
      : "");
    const result = preparePortRange({ ...decided(), configPath, outputDir: dir, run });
    assert.equal(result.status, "skipped");
    assert.equal(result.retained, join(dir, "config.runtime-44000-45000.toml"));
    assert.equal(readFileSync(configPath, "utf8"), CONFIG, "已提交的配置不被改写");
    assert.equal(existsSync(rangeConfigPath(dir, 43493, CANDIDATE_MAX)), false, "不预先生成带范围的文件");
  });
});

test("无法连接 Docker 上下文不等同于容器不存在", () => {
  withDir(({ dir, configPath }) => {
    const run = () => { throw new Error("context not found"); };
    assert.throws(() => preparePortRange({ ...decided(), configPath, outputDir: dir, run }), /无法确认/u);
    const renamed = (args) => {
      if (isContainerInspect(args)) throw new Error("Error: No such object: new-server");
      return "old-service-id\n";
    };
    assert.throws(() => preparePortRange({ ...decided(), configPath, outputDir: dir,
      container: "new-server", run: renamed }), /仍有旧 OpenSandbox 服务/u);
  });
});

test("非 Windows 或无法判定宿主时同样跳过", () => {
  withDir(({ dir, configPath }) => {
    const linux = preparePortRange({ ...decided({ platform: "linux" }), configPath, outputDir: dir, run: () => "0\n" });
    assert.equal(linux.status, "skipped");
    const remote = preparePortRange({
      ...decided({ env: { DOCKER_HOST: "tcp://10.0.0.5:2375" } }),
      configPath, outputDir: dir, run: (args) => {
        if (isContainerInspect(args)) throw new Error("Error: No such object: deepsonar-opensandbox");
        return "";
      },
    });
    assert.equal(remote.status, "skipped");
    assert.throws(() => preparePortRange({
      ...decided({ env: { DOCKER_HOST: "ssh://remote" } }), configPath, outputDir: dir,
      run: () => mountedAt("/run/desktop/mnt/host/c/existing/config.toml"),
    }), /远程 Docker/u);
  });
});

test("verify 只有在容器真的挂载并读到新范围时才通过", () => {
  const mountsOk = (args) => (isContainerInspect(args)
    ? mountedAt("/srv/deploy/opensandbox/config.runtime-43493-49000.toml")
    : "[docker]\nport_range_min = 43493\nport_range_max = 49000\n");
  const ok = verifyAppliedPortRange({ expectedPath: "/srv/deploy/opensandbox/config.runtime-43493-49000.toml", min: 43493, max: 49000, run: mountsOk });
  assert.equal(ok.ok, true);
  const custom = "/srv/deploy/my-config.toml";
  const customMount = verifyAppliedPortRange({ expectedPath: custom, run: (args) => {
    assert.deepEqual(args.slice(0, 2), ["container", "inspect"]);
    return mountedAt(custom);
  } });
  assert.equal(customMount.ok, true);

  const wrongMount = verifyAppliedPortRange({
    expectedPath: "/srv/deploy/opensandbox/config.runtime-43493-49000.toml", min: 43493, max: 49000,
    run: (args) => (isContainerInspect(args) ? mountedAt("/other/config.runtime-43493-49000.toml") : ""),
  });
  assert.equal(wrongMount.ok, false, "还挂旧文件就是没生效");

  const staleInside = verifyAppliedPortRange({
    expectedPath: "/srv/deploy/opensandbox/config.runtime-43493-49000.toml", min: 43493, max: 49000,
    run: (args) => (isContainerInspect(args)
      ? mountedAt("/srv/deploy/opensandbox/config.runtime-43493-49000.toml")
      : "[docker]\nport_range_min = 40000\nport_range_max = 49000\n"),
  });
  assert.equal(staleInside.ok, false, "容器里还是旧范围就不算应用");
  assert.match(staleInside.reason, /40000-49000/u);
});

test("verify 在 win32 下把 daemon 宿主机挂载路径映射回规范 Windows 路径比对", () => {
  const desktopOk = verifyAppliedPortRange({
    platform: "win32",
    expectedPath: "C:\\existing path\\config.runtime-43493-49000.toml",
    min: 43493,
    max: 49000,
    run: (args) => (isContainerInspect(args)
      ? mountedAt("/run/desktop/mnt/host/c/existing path/config.runtime-43493-49000.toml")
      : "[docker]\nport_range_min = 43493\nport_range_max = 49000\n"),
  });
  assert.equal(desktopOk.ok, true);

  const hostMntOk = verifyAppliedPortRange({
    platform: "win32",
    expectedPath: "D:\\deploy\\opensandbox\\config.runtime-43493-49000.toml",
    min: 43493,
    max: 49000,
    run: (args) => (isContainerInspect(args)
      ? mountedAt("/host_mnt/d/deploy/opensandbox/config.runtime-43493-49000.toml")
      : "[docker]\nport_range_min = 43493\nport_range_max = 49000\n"),
  });
  assert.equal(hostMntOk.ok, true);

  const driveMismatch = verifyAppliedPortRange({
    platform: "win32",
    expectedPath: "C:\\existing path\\config.runtime-43493-49000.toml",
    min: 43493,
    max: 49000,
    run: (args) => (isContainerInspect(args)
      ? mountedAt("/run/desktop/mnt/host/d/existing path/config.runtime-43493-49000.toml")
      : "[docker]\nport_range_min = 43493\nport_range_max = 49000\n"),
  });
  assert.equal(driveMismatch.ok, false);
});

test("verify 兼容 CRLF、行尾空白与行内注释", () => {
  const expectedPath = "/srv/deploy/opensandbox/config.runtime-43493-49000.toml";
  const crlfOnly = verifyAppliedPortRange({
    expectedPath,
    min: 43493,
    max: 49000,
    run: (args) => (isContainerInspect(args)
      ? mountedAt(expectedPath)
      : "[docker]\r\nport_range_min = 43493\r\nport_range_max = 49000\r\n"),
  });
  assert.equal(crlfOnly.ok, true);

  const inlineComments = verifyAppliedPortRange({
    expectedPath,
    min: 43493,
    max: 49000,
    run: (args) => (isContainerInspect(args)
      ? mountedAt(expectedPath)
      : "[docker]\r\nport_range_min = 43493   # deploy selected\r\nport_range_max = 49000\t # upper bound  \n"),
  });
  assert.equal(inlineComments.ok, true);
});

test("已有容器跳过改范围时保留实际挂载，挂载源不能回落默认 config.toml", () => {
  withDir(({ dir, configPath }) => {
    const previous = rangeConfigPath(dir, 44000, 45000);
    writeFileSync(previous, CONFIG, "utf8");
    const result = preparePortRange({
      ...decided(), configPath, outputDir: dir,
      run: (args) => (isContainerInspect(args) ? mountedAt(previous) : ""),
    });
    assert.equal(result.status, "skipped");
    assert.equal(result.retained, previous, "保留容器实际挂着的那份");
    assert.equal(existsSync(rangeConfigPath(dir, 43493, CANDIDATE_MAX)), false, "本轮不生成新范围文件");
  });
});

test("#1691 纯 IPv4 Linux 首次安装写入 config.runtime-ipv4.toml 且不改已提交 config.toml", () => {
  withDir(({ dir, configPath }) => {
    const calls = [];
    const run = (args) => {
      if (isContainerInspect(args)) throw new Error("Error: No such object: deepsonar-worker-opensandbox");
      calls.push(args);
      return "";
    };
    const result = preparePortRange({
      platform: "linux",
      env: {},
      configPath,
      outputDir: dir,
      container: "deepsonar-worker-opensandbox",
      composeProject: "deepsonar-worker",
      dockerRun: (args) => (args[1] === "show" ? "default\n" : ""),
      probePath: (p) => (p === LINUX_PROC_IPV4_DIR ? "present" : "missing"),
      run,
    });
    assert.deepEqual(calls, [[
      "ps", "--all",
      "--filter", "label=com.docker.compose.project=deepsonar-worker",
      "--filter", "label=com.docker.compose.service=opensandbox",
      "--format", "{{.ID}}",
    ]]);
    assert.equal(result.status, "written");
    assert.equal(result.disableIpv6, false);
    assert.equal(result.path, ipv4ConfigPath(dir));
    assert.equal(parseEgressDisableIpv6(readFileSync(result.path, "utf8")), false);
    assert.equal(parseEgressDisableIpv6(readFileSync(configPath, "utf8")), true, "已提交 config.toml 不得被修改");
    assert.deepEqual(readdirSync(dir).filter((name) => name.endsWith(".tmp")), []);
  });
});

test("#1691 纯 IPv4 Linux 已有容器保留挂载、挂载不明或双栈宿主分别按契约处理", () => {
  withDir(({ dir, configPath }) => {
    const live = join(dir, "config.toml");
    const retained = preparePortRange({
      platform: "linux",
      env: {},
      configPath,
      outputDir: dir,
      dockerRun: (args) => (args[1] === "show" ? "default\n" : ""),
      probePath: (p) => (p === LINUX_PROC_IPV4_DIR ? "present" : "missing"),
      run: (args) => (isContainerInspect(args) ? mountedAt(live) : ""),
    });
    assert.equal(retained.status, "skipped");
    assert.equal(retained.retained, live);
    assert.equal(existsSync(ipv4ConfigPath(dir)), false);

    assert.throws(() => preparePortRange({
      platform: "linux",
      env: {},
      configPath,
      outputDir: dir,
      dockerRun: (args) => (args[1] === "show" ? "default\n" : ""),
      probePath: (p) => (p === LINUX_PROC_IPV4_DIR ? "present" : "missing"),
      run: () => { throw new Error("Cannot connect to the Docker daemon"); },
    }), /已停止本轮部署/u);

    let dockerCalled = false;
    const dualStack = preparePortRange({
      platform: "linux",
      env: {},
      configPath,
      outputDir: dir,
      dockerRun: (args) => (args[1] === "show" ? "default\n" : ""),
      probePath: () => "present",
      run: () => { dockerCalled = true; return ""; },
    });
    assert.equal(dualStack.status, "skipped");
    assert.equal(dockerCalled, false, "双栈 Linux 不触发容器巡检或改写");
  });
});

test("#1691 verifyAppliedPortRange 核验纯 IPv4 容器挂载与 [egress].disable_ipv6 = false", () => {
  const expectedPath = "/srv/deploy/opensandbox/config.runtime-ipv4.toml";
  const ok = verifyAppliedPortRange({
    platform: "linux",
    expectedPath,
    disableIpv6: false,
    run: (args) => (isContainerInspect(args)
      ? mountedAt(expectedPath)
      : "[egress]\r\ndisable_ipv6 = false  # ipv4-only\r\n"),
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.disableIpv6, false);

  const stale = verifyAppliedPortRange({
    platform: "linux",
    expectedPath,
    disableIpv6: false,
    run: (args) => (isContainerInspect(args)
      ? mountedAt(expectedPath)
      : "[egress]\ndisable_ipv6 = true\n"),
  });
  assert.equal(stale.ok, false);
  assert.match(stale.reason, /disable_ipv6/u);
});
