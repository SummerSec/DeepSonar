#!/usr/bin/env node
/** Negotiate a bind mount before Compose runs. An existing container always keeps its source. */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { decidePortRange, rewritePortRange, targetsRemoteDockerHost, writeFileAtomic } from "./resolve-port-range.mjs";

export const DOCKER_TIMEOUT_MS = 10_000;
export const OPEN_SANDBOX_CONTAINER = "deepsonar-opensandbox";

/** 文件名带范围：Compose 靠挂载源变化识别「需要重建」。 */
export function rangeConfigPath(outputDir, min, max) {
  return path.join(outputDir, `config.runtime-${min}-${max}.toml`);
}

function defaultRun(args, timeoutMs = DOCKER_TIMEOUT_MS) {
  return execFileSync("docker", args, {
    encoding: "utf8",
    windowsHide: true,
    timeout: timeoutMs,
    killSignal: "SIGKILL",
  });
}

const ABSENT_CONTAINER_PREFIXES = [
  "error: no such object: ",
  "error: no such container: ",
  "error response from daemon: no such container: ",
  "error response from daemon: no such object: ",
];

/**
 * 运行中容器**实际挂载**的配置路径。忙时保留的就是这一份：不能按目录里的文件名排序猜，
 * 历史残留文件会让挂载源被换成另一份，Compose 随即重建正在服务任务的容器。
 * - `absent`：容器不存在，这台宿主没有运行中的 OpenSandbox，改挂载不会打断任何沙箱；
 * - `unknown`：读不到或没挂载配置，调用方必须放弃本轮，不触碰 OpenSandbox。
 */
export function currentConfigMountSource(run = defaultRun, container = OPEN_SANDBOX_CONTAINER) {
  let out;
  try {
    out = run(["container", "inspect", "--format", '{{range .Mounts}}{{if eq .Type "bind"}}{{.Destination}}={{.Source}}\n{{end}}{{end}}', container]);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const rawDiagnostic = error?.stderr != null && String(error.stderr).trim() ? String(error.stderr) : message;
    const lines = rawDiagnostic
      .split(/\r?\n/u)
      .map((line) => line.trim().toLowerCase())
      .filter((line) => line && !line.startsWith("warning:"));
    const target = container.toLowerCase();
    if (lines.length === 1 && ABSENT_CONTAINER_PREFIXES.some((prefix) => lines[0] === prefix + target)) {
      return { state: "absent" };
    }
    return { state: "unknown", reason: message };
  }
  for (const line of String(out ?? "").split(/\r?\n/u)) {
    const index = line.indexOf("=");
    if (index <= 0) continue;
    const destination = line.slice(0, index).trim();
    const source = line.slice(index + 1).trim();
    if (destination === "/etc/opensandbox/config.toml" && source) return { state: "mounted", source };
  }
  return { state: "unknown", reason: `${container} 没有挂载 /etc/opensandbox/config.toml` };
}

// Docker Desktop reports daemon-side drive paths. Compose needs the same client-side bind source.
function clientPath(source, platform) {
  if (platform !== "win32") return source;
  const match = /^\/(?:run\/desktop\/mnt\/host|host_mnt)\/([a-z])\/(.*)$/iu.exec(source);
  if (!match) return source;
  return path.win32.normalize(`${match[1].toUpperCase()}:\\${match[2]}`);
}

export function preparePortRange(input) {
  const { configPath, outputDir, platform = process.platform, env = process.env, readRanges,
    run = defaultRun, container = OPEN_SANDBOX_CONTAINER } = input;
  if (platform !== "win32") return { status: "skipped", reason: "host is not win32" };
  const mount = currentConfigMountSource(run, container);
  if (mount.state === "unknown") throw new Error("无法确认 OpenSandbox 配置挂载，已停止本轮部署：" + mount.reason);
  if (mount.state === "mounted") {
    if (targetsRemoteDockerHost(env, { run: input.dockerRun })) {
      throw new Error("无法将远程 Docker 的现有挂载核实为本机文件，请在 Docker 宿主执行部署");
    }
    return { status: "skipped", retained: clientPath(mount.source, platform),
      reason: "保留现有容器的配置挂载；端口范围变更须在排空并移除旧服务的维护窗口生效" };
  }
  // A changed container_name can make inspect miss the existing Compose service.
  const existing = run(["ps", "--all", "--filter", "label=com.docker.compose.project=deepsonar",
    "--filter", "label=com.docker.compose.service=opensandbox", "--format", "{{.ID}}"]);
  if (String(existing).trim()) throw new Error("Compose 项目仍有旧 OpenSandbox 服务，请在维护窗口核实容器名");
  const decision = decidePortRange({ platform, env, readRanges, dockerRun: input.dockerRun });
  if (decision.status !== "decided") return { status: "skipped", reason: decision.reason };
  const { min, max } = decision.gap;
  const target = rangeConfigPath(outputDir, min, max);
  const rewritten = rewritePortRange(readFileSync(configPath, "utf8"), min, max);
  writeFileAtomic(target, rewritten);
  return { status: "written", path: target, min, max };
}


/** 部署后核对：容器挂载的是新文件，容器里读到的就是新范围。 */
export function verifyAppliedPortRange(input) {
  const {
    expectedPath,
    min,
    max,
    container = OPEN_SANDBOX_CONTAINER,
    platform = process.platform,
    run = defaultRun,
  } = input;
  const pathApi = platform === "win32" ? path.win32 : path;
  const mount = currentConfigMountSource(run, container);
  if (mount.state !== "mounted" || pathApi.relative(clientPath(mount.source, platform), expectedPath) !== "") {
    return { ok: false, reason: `${container} 的配置挂载与部署选定的文件不符` };
  }
  if (min === undefined && max === undefined) return { ok: true };
  let inside;
  try {
    inside = run(["exec", container, "cat", "/etc/opensandbox/config.toml"]);
  } catch (error) {
    return { ok: false, reason: `无法读取容器内配置：${error instanceof Error ? error.message : String(error)}` };
  }
  const minMatch = /^port_range_min\s*=\s*(\d+)\s*(?:#.*)?$/mu.exec(String(inside ?? ""));
  const maxMatch = /^port_range_max\s*=\s*(\d+)\s*(?:#.*)?$/mu.exec(String(inside ?? ""));
  if (!minMatch || !maxMatch || Number(minMatch[1]) !== min || Number(maxMatch[1]) !== max) {
    return { ok: false, reason: `容器内范围是 ${minMatch?.[1] ?? "?"}-${maxMatch?.[1] ?? "?"}，期望 ${min}-${max}` };
  }
  return { ok: true, min, max };
}

function parseArgs(argv) {
  const args = new Map();
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg.startsWith("--")) continue;
    args.set(arg.slice(2), argv[index + 1]);
    index += 1;
  }
  return args;
}

function main(argv) {
  const [command, ...rest] = argv;
  const args = parseArgs(rest);
  const container = args.get("container") || OPEN_SANDBOX_CONTAINER;
  if (command === "prepare") {
    const result = preparePortRange({
      configPath: args.get("config"),
      outputDir: args.get("output-dir"),
      container,
    });
    if (result.status === "written") {
      // 最后一行是路径，部署脚本据此导出 OPENSANDBOX_CONFIG_FILE。
      process.stdout.write(`${result.path}\n`);
      return 0;
    }
    process.stderr.write(`[port-range] ${result.reason}\n`);
    // 忙时跳过要沿用容器实际挂着的那一份，挂载源不变，Compose 才不会重建。
    if (result.retained) process.stdout.write(`${result.retained}\n`);
    return 0;
  }
  if (command === "verify") {
    const expectedPath = args.get("path");
    const range = /^config\.runtime-(\d+)-(\d+)\.toml$/u.exec(path.basename(expectedPath));
    const min = args.get("min") ?? range?.[1];
    const max = args.get("max") ?? range?.[2];
    const result = verifyAppliedPortRange({
      expectedPath,
      min: min === undefined ? undefined : Number(min),
      max: max === undefined ? undefined : Number(max),
      container,
    });
    if (result.ok) {
      const detail = result.min === undefined ? "retained bind source" : `${result.min}-${result.max}`;
      process.stdout.write(`[port-range] running container uses ${detail}\n`);
      return 0;
    }
    process.stderr.write(`[port-range] NOT APPLIED: ${result.reason}\n`);
    return 1;
  }
  throw new Error("usage: apply-port-range.mjs prepare|verify --config … --output-dir … [--container …]");
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (invokedDirectly) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`[port-range] ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
