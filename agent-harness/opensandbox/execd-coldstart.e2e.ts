/**
 * #1394 试验：新沙箱 execd 尚未就绪时，客户端到底观察到什么、服务端错误路径是否吞掉关闭帧。
 *
 * 只在 GitHub Actions 的干净 runner 上跑（需要 docker + 已启动的 pinned OpenSandbox），
 * 不在本地执行。输出为 JSON 事实，不做结论判定以外的推断：
 *  - phase=natural：沙箱创建后立即执行私有文件协议（自然冷启动窗口）；
 *  - phase=forced ：docker pause 掉沙箱容器，强制 execd 不可达，复现握手超时形态。
 *
 * 期望（#1409 之后）：两种形态都必须归因 transport_unreachable，且错误文本不得回显
 * 凭据值；若出现 protocol_unexpected 说明归因退化，脚本以非零退出。
 */
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";

const apiKey = process.env.OPEN_SANDBOX_API_KEY?.trim();
const domain = process.env.OPEN_SANDBOX_DOMAIN?.trim();
const image = process.env.EXECD_COLDSTART_IMAGE?.trim();
if (!apiKey || !domain || !image) {
  throw new Error("OPEN_SANDBOX_API_KEY, OPEN_SANDBOX_DOMAIN and EXECD_COLDSTART_IMAGE are required");
}

const opensandbox = await import(new URL("../../packages/runtime-sandbox/dist/opensandbox.js", import.meta.url).href);
const privateFiles = await import(new URL("../../packages/runtime-sandbox/dist/private-job-files.js", import.meta.url).href);

interface PhaseFact {
  phase: string;
  outcome: "ok" | "transport_unreachable" | "protocol_unexpected" | "other_error" | "pause_unavailable";
  reason?: string;
  duration_ms: number;
  leaked_secret?: boolean;
  message?: string;
}

const facts: PhaseFact[] = [];
const token = `synthetic-${randomUUID()}`;
const files = { "control-token": token };

const client = opensandbox.createSdkOpenSandboxClient({ domain, apiKey, protocol: "http", useServerProxy: true });
const sandbox = await client.create({
  image,
  env: {},
  metadata: { "deepsonar.job": randomUUID(), "deepsonar.attempt": randomUUID() },
  resource: { cpu: "1", memory: "512Mi" },
  timeoutSeconds: null,
  networkPolicy: { defaultAction: "deny", egress: [] },
  volumes: [],
});
console.log(`sandbox=${sandbox.id} reporting trials`);

const host = opensandbox.createOpenSandboxRuntimeHost(sandbox);

async function attempt(phase: string): Promise<void> {
  const started = Date.now();
  try {
    const materialized = await privateFiles.materializePrivateJobFiles(host, files);
    await materialized.cleanup().catch(() => undefined);
    facts.push({ phase, outcome: "ok", duration_ms: Date.now() - started });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const reason = /reason=([a-z_]+)/u.exec(message)?.[1];
    const outcome = reason === "transport_unreachable" || reason === "protocol_unexpected"
      ? reason : "other_error";
    facts.push({ phase, outcome, ...(reason ? { reason } : {}), duration_ms: Date.now() - started,
      leaked_secret: message.includes(token), message });
  }
}

function docker(args: string[]): { status: number | null; stdout: string } {
  const rendered = spawnSync("docker", args, { encoding: "utf8" });
  return { status: rendered.status, stdout: `${rendered.stdout ?? ""}${rendered.stderr ?? ""}` };
}

const container = opensandbox.openSandboxDockerContainerName(sandbox.id);
try {
  // 自然窗口：create 返回后立刻发起协议，尽量撞上 execd 启动窗口。
  await attempt("natural");

  // 强制形态：暂停沙箱容器后后端握手必然拿不到响应，覆盖错误路径与关闭帧行为。
  if (docker(["pause", container]).status === 0) {
    await attempt("forced");
    docker(["unpause", container]);
  } else {
    facts.push({ phase: "forced", outcome: "pause_unavailable", duration_ms: 0 });
  }
} finally {
  console.log(JSON.stringify({ sandbox_id: sandbox.id, container, facts }, null, 2));
  await sandbox.kill().catch(() => undefined);
  await sandbox.close().catch(() => undefined);
}

const leaked = facts.some(fact => fact.leaked_secret === true);
const regressed = facts.some(fact => fact.outcome === "protocol_unexpected");
if (leaked || regressed) {
  console.error(leaked ? "FAIL: 错误文本回显了凭据值" : "FAIL: 冷启动失败被归因为 protocol_unexpected");
  process.exit(1);
}
console.log(`OK: outcomes=${facts.map(fact => `${fact.phase}:${fact.outcome}`).join(",")}`);