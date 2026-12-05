#!/usr/bin/env node
/**
 * 把实测端口范围安全地应用到运行中的 OpenSandbox（#1473 / #1474 评审）。
 *
 * 两件事：
 * 1. prepare：解析出本次范围后写到**文件名带范围**的配置（`config.runtime-<min>-<max>.toml`）。
 *    挂载源随范围变化 → Compose 认为服务定义变了，`up -d` 才会重建 opensandbox 容器；
 *    否则只改文件内容，旧容器会继续用旧范围。
 *    重建会杀掉宿主上的沙箱，所以先用数据库里的租约数确认「没有沙箱在用」；有租约就
 *    本轮不改范围，只打印原因，保持现状。
 * 2. verify：部署后核对运行中的容器确实挂载了新文件、容器里读到的就是新范围。
 */
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { decidePortRange } from "./resolve-port-range.mjs";

export const DOCKER_TIMEOUT_MS = 10_000;
export const OPEN_SANDBOX_CONTAINER = "deepsonar-opensandbox";

const LEASE_QUERY = "select count(*) from worker_sandbox_leases";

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

/**
 * 上一轮已经生成的范围文件。忙时不能改范围，但也**不能**让挂载源回落到默认
 * opensandbox/config.toml：挂载源一变，Compose 会重建正在服务任务的 opensandbox。
 */
export function retainedRangeConfig(outputDir) {
  try {
    const names = readdirSync(outputDir)
      .filter((name) => /^config\.runtime-\d+-\d+\.toml$/u.test(name))
      .sort((a, b) => a.localeCompare(b));
    const last = names.at(-1);
    return last ? path.join(outputDir, last) : null;
  } catch {
    return null;
  }
}

/** 运行中的沙箱数量。查不出来就返回 null：调用方据此拒绝重建，不猜。 */
export function countActiveLeases(run, project = "deepsonar") {
  try {
    const out = run(["compose", "-p", project, "exec", "-T", "postgres",
      "psql", "-U", "deepsonar", "-d", "deepsonar", "-tAc", LEASE_QUERY]);
    const value = Number.parseInt(String(out ?? "").trim(), 10);
    return Number.isFinite(value) ? value : null;
  } catch {
    return null;
  }
}

/**
 * 解析并写入本次范围；返回写入路径。任何不该动的理由都返回 `{ status: "skipped" }`。
 */
export function preparePortRange(input) {
  const { configPath, outputDir, project = "deepsonar", env = process.env, readRanges, run = defaultRun } = input;
  const decision = decidePortRange({ platform: input.platform, env, readRanges, dockerRun: input.dockerRun });
  if (decision.status !== "decided") return { status: "skipped", reason: decision.reason };
  const { min, max } = decision.gap;
  const active = countActiveLeases(run, project);
  if (active === null) {
    return { status: "skipped", reason: "无法确认运行中的沙箱数量（数据库查询失败），本轮不改端口范围" };
  }
  if (active > 0) {
    return { status: "skipped", reason: `${active} 个沙箱仍在使用该宿主，本轮不改端口范围；它们结束后重跑 up` };
  }
  const target = rangeConfigPath(outputDir, min, max);
  const rewritten = rewrite(readFileSync(configPath, "utf8"), min, max);
  writeFileSync(target, rewritten, "utf8");
  return { status: "written", path: target, min, max };
}

function rewrite(toml, min, max) {
  const text = String(toml ?? "");
  if (!/^port_range_min\s*=/mu.test(text) || !/^port_range_max\s*=/mu.test(text)) {
    throw new Error("config.toml is missing port_range_min/port_range_max under [docker]");
  }
  return text
    .replace(/^port_range_min\s*=.*$/mu, `port_range_min = ${min}`)
    .replace(/^port_range_max\s*=.*$/mu, `port_range_max = ${max}`);
}

/** 部署后核对：容器挂载的是新文件，容器里读到的就是新范围。 */
export function verifyAppliedPortRange(input) {
  const { expectedPath, min, max, container = OPEN_SANDBOX_CONTAINER, run = defaultRun } = input;
  const expectedName = path.basename(expectedPath);
  let mounts;
  try {
    mounts = run(["inspect", "--format", "{{range .Mounts}}{{.Source}} {{end}}", container]);
  } catch (error) {
    return { ok: false, reason: `无法读取容器挂载：${error instanceof Error ? error.message : String(error)}` };
  }
  if (!String(mounts ?? "").includes(expectedName)) {
    return { ok: false, reason: `${container} 没有挂载 ${expectedName}：新范围还没被采用` };
  }
  let inside;
  try {
    inside = run(["exec", container, "cat", "/etc/opensandbox/config.toml"]);
  } catch (error) {
    return { ok: false, reason: `无法读取容器内配置：${error instanceof Error ? error.message : String(error)}` };
  }
  const minMatch = /^port_range_min\s*=\s*(\d+)$/mu.exec(String(inside ?? ""));
  const maxMatch = /^port_range_max\s*=\s*(\d+)$/mu.exec(String(inside ?? ""));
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
  const project = args.get("project") ?? "deepsonar";
  if (command === "prepare") {
    const result = preparePortRange({
      configPath: args.get("config"),
      outputDir: args.get("output-dir"),
      project,
    });
    if (result.status === "written") {
      // 最后一行是路径，部署脚本据此导出 OPENSANDBOX_CONFIG_FILE。
      process.stdout.write(`[port-range] ${result.min}-${result.max}\n${result.path}\n`);
      return 0;
    }
    const retained = retainedRangeConfig(args.get("output-dir"));
    process.stdout.write(`[port-range] skipped: ${result.reason}; keeping current range\n`);
    // 保留上一轮的范围文件：忙时跳过也要让挂载源保持稳定，不能回落到默认文件。
    if (retained) process.stdout.write(`${retained}\n`);
    return 0;
  }
  if (command === "verify") {
    const result = verifyAppliedPortRange({
      expectedPath: args.get("path"),
      min: Number(args.get("min")),
      max: Number(args.get("max")),
      container: args.get("container") ?? OPEN_SANDBOX_CONTAINER,
    });
    if (result.ok) {
      process.stdout.write(`[port-range] running container uses ${result.min}-${result.max}\n`);
      return 0;
    }
    process.stderr.write(`[port-range] NOT APPLIED: ${result.reason}\n`);
    return args.has("strict") ? 1 : 0;
  }
  throw new Error("usage: apply-port-range.mjs prepare|verify --config … --output-dir … [--project …]");
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (invokedDirectly) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    // 探测失败不能阻塞部署；已提交的配置仍然可用。
    process.stderr.write(`[port-range] skipped: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 0;
  }
}