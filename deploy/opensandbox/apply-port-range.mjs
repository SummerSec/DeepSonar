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
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { decidePortRange } from "./resolve-port-range.mjs";

export const DOCKER_TIMEOUT_MS = 10_000;
export const OPEN_SANDBOX_CONTAINER = "deepsonar-opensandbox";

/**
 * 这台宿主上还有没有沙箱在用。只数**本地** worker 的租约：远程 Worker 的租约不代表本机忙。
 * 另外把「provision 效果还没结算或未知」也算进来：创建回执丢失时 reservation 已经释放，
 * 但宿主可能已经建出了沙箱，只查租约表会漏掉这种情况。
 */
const LOCAL_SANDBOX_QUERY = `select
  (select count(*) from worker_sandbox_leases l join worker_nodes w on w.id = l.worker_id where w.kind = 'local')
+ (select count(*) from job_attempt_effects where effect_kind = 'provision' and status in ('effect_pending', 'unknown'))`;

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
 * 运行中容器**实际挂载**的配置路径。忙时保留的就是这一份：不能按目录里的文件名排序猜，
 * 历史残留文件会让挂载源被换成另一份，Compose 随即重建正在服务任务的容器。
 * - `absent`：容器不存在，这台宿主没有运行中的 OpenSandbox，改挂载不会打断任何沙箱；
 * - `unknown`：读不到或没挂载配置，调用方必须放弃本轮，不触碰 OpenSandbox。
 */
export function currentConfigMountSource(run = defaultRun, container = OPEN_SANDBOX_CONTAINER) {
  let out;
  try {
    out = run(["inspect", "--format", "{{range .Mounts}}{{.Destination}}={{.Source}}\n{{end}}", container]);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/no such (?:object|container)|not found/iu.test(message)) return { state: "absent" };
    return { state: "unknown", reason: message };
  }
  for (const line of String(out ?? "").split("\n")) {
    const index = line.indexOf("=");
    if (index <= 0) continue;
    const destination = line.slice(0, index).trim();
    const source = line.slice(index + 1).trim();
    if (destination === "/etc/opensandbox/config.toml" && source) return { state: "mounted", source };
  }
  return { state: "unknown", reason: `${container} 没有挂载 /etc/opensandbox/config.toml` };
}

/** 本机在用沙箱数量。查不出来就返回 null：调用方据此拒绝重建，不猜。 */
export function countActiveLeases(run, project = "deepsonar") {
  try {
    const out = run(["compose", "-p", project, "exec", "-T", "postgres",
      "psql", "-U", "deepsonar", "-d", "deepsonar", "-tAc", LOCAL_SANDBOX_QUERY]);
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
  const mount = currentConfigMountSource(run);
  if (mount.state === "unknown") {
    return { status: "skipped", reason: `无法确认运行中容器挂载的配置（${mount.reason}），本轮不触碰 OpenSandbox` };
  }
  const active = countActiveLeases(run, project);
  if (active === null) {
    return { status: "skipped", reason: "无法确认运行中的沙箱数量（数据库查询失败），本轮不改端口范围" };
  }
  if (active > 0) {
    return {
      status: "skipped",
      retained: mount.state === "mounted" ? mount.source : null,
      reason: `${active} 个沙箱仍在使用该宿主，本轮不改端口范围；它们结束后重跑 up`,
    };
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
    process.stdout.write(`[port-range] skipped: ${result.reason}; keeping current range\n`);
    // 忙时跳过要沿用容器实际挂着的那一份，挂载源不变，Compose 才不会重建。
    if (result.retained) process.stdout.write(`${result.retained}\n`);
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