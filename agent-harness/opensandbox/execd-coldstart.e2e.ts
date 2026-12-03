/**
 * #1394 关单验收：真实隔离 OpenSandbox 上的冷启动两态。只在 GitHub Actions 的干净
 * runner 上跑（需要 docker + 已启动的 pinned OpenSandbox），不在本地执行。
 *
 * 关单只认两个结果：
 *  A. 沙箱晚一点就绪（容器先被暂停、数秒后恢复）→ 任务照常启动，凭据写入一次；
 *  B. 超过期限还没就绪 → 系统在期限内停止，凭据一个字节都不写。
 *
 * 任一条件不成立，脚本以非零退出，并把每条事实打成 JSON 供 artifact 留证。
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

/** 与 privateFilesDeadlineMs() 默认值一致；B 场景用它判定「期限内停住」。 */
const READINESS_DEADLINE_MS = 15_000;
const DELAYED_READY_AFTER_MS = 4_000;

interface Fact {
  phase: "baseline" | "delayed_ready" | "never_ready" | "protocol_interrupted";
  outcome: "ok" | "transport_unreachable" | "protocol_unexpected" | "host_unavailable" | "other_error";
  duration_ms: number;
  credential_dirs: number | null;
  leaked_secret: boolean;
  message?: string;
}

const facts: Fact[] = [];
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
const container = opensandbox.openSandboxDockerContainerName(sandbox.id);
console.log(`sandbox=${sandbox.id} container=${container}`);

const host = opensandbox.createOpenSandboxRuntimeHost(sandbox);
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

function docker(args: string[]): number | null {
  return spawnSync("docker", args, { encoding: "utf8" }).status;
}

/** 凭据目录只在 create 成功写入后存在；暂停期间不查询，先恢复再点算。 */
async function credentialDirs(): Promise<number | null> {
  try {
    const listed = await sandbox.run("sh -c 'ls -1d /workspace/.deepsonar-credentials-* 2>/dev/null | wc -l'");
    const count = Number.parseInt(listed.stdout.trim(), 10);
    return Number.isFinite(count) ? count : null;
  } catch {
    return null;
  }
}

async function attempt(phase: Fact["phase"], unpauseAfterMs?: number, killAfterMs?: number): Promise<Fact> {
  const resume = unpauseAfterMs === undefined ? undefined
    : (async () => { await sleep(unpauseAfterMs); docker(["unpause", container]); })();
  const killer = killAfterMs === undefined ? undefined
    : (async () => { await sleep(killAfterMs); docker(["kill", container]); })();
  const started = Date.now();
  try {
    const materialized = await privateFiles.materializePrivateJobFiles(host, files);
    // 凭据目录必须在 cleanup 之前点算，否则会把「写过又清理掉」误判成没写。
    const written = await credentialDirs();
    await materialized.cleanup().catch(() => undefined);
    if (resume) await resume;
    docker(["unpause", container]);
    if (killer) await killer;
    return { phase, outcome: "ok", duration_ms: Date.now() - started, credential_dirs: written, leaked_secret: false };
  } catch (error) {
    if (resume) await resume;
    docker(["unpause", container]);
    if (killer) await killer;
    const message = error instanceof Error ? error.message : String(error);
    const reason = /reason=([a-z_]+)/u.exec(message)?.[1];
    const outcome = reason === "transport_unreachable" || reason === "protocol_unexpected" || reason === "host_unavailable"
      ? reason : "other_error";
    return { phase, outcome, duration_ms: Date.now() - started, credential_dirs: await credentialDirs(),
      leaked_secret: message.includes(token), message };
  }
}

try {
  // 0. 基线：execd 已就绪时照常写凭据，证明两态对照不是假阳性。
  facts.push(await attempt("baseline"));

  // A. 晚一点就绪：创建后立刻暂停，4s 后恢复；探活必须在预算内等到并照常写入。
  if (docker(["pause", container]) !== 0) throw new Error(`无法暂停 ${container}`);
  facts.push(await attempt("delayed_ready", DELAYED_READY_AFTER_MS));

  // B. 一直不就绪：暂停后不再恢复，期限到就必须停住且不写凭据。
  if (docker(["pause", container]) !== 0) throw new Error(`无法暂停 ${container}`);
  facts.push(await attempt("never_ready"));

  // C. 进入协议阶段后断线：已开始写凭据时被杀，必须仍按传输不可用归因，且不得自动重试（至多一个凭据目录）。
  facts.push(await attempt("protocol_interrupted", undefined, 60));
} finally {
  console.log(JSON.stringify({ sandbox_id: sandbox.id, container, facts }, null, 2));
  await sandbox.kill().catch(() => undefined);
  await sandbox.close().catch(() => undefined);
}

const baseline = facts.find(fact => fact.phase === "baseline");
const delayed = facts.find(fact => fact.phase === "delayed_ready");
const never = facts.find(fact => fact.phase === "never_ready");
const interrupted = facts.find(fact => fact.phase === "protocol_interrupted");
const problems: string[] = [];
if (baseline?.outcome !== "ok" || (baseline?.credential_dirs ?? 0) < 1) problems.push("基线：就绪沙箱未写入凭据");
if (delayed?.outcome !== "ok") problems.push(`A 晚一点就绪未成功启动：${delayed?.outcome}`);
if ((delayed?.duration_ms ?? 0) < DELAYED_READY_AFTER_MS) problems.push("A 未真的等到宿主就绪（耗时短于暂停窗口）");
if ((delayed?.credential_dirs ?? 0) < 1) problems.push("A 就绪后没有写入凭据");
if (never?.outcome !== "host_unavailable") problems.push(`B 未按宿主未就绪归因：${never?.outcome}`);
if ((never?.duration_ms ?? Infinity) > READINESS_DEADLINE_MS + 5_000) problems.push("B 未在期限内停止");
if ((never?.credential_dirs ?? 1) !== 0) problems.push("B 超期仍写入了凭据");
if (interrupted?.outcome !== "transport_unreachable") problems.push(`C 协议阶段断线未按传输不可用归因：${interrupted?.outcome}`);
if ((interrupted?.credential_dirs ?? 0) > 1) problems.push("C 断线后发生了自动重试（出现多个凭据目录）");
if (facts.some(fact => fact.leaked_secret)) problems.push("错误文本回显了凭据值");

if (problems.length) {
  console.error(`FAIL: ${problems.join("；")}`);
  process.exit(1);
}
console.log(`OK: ${facts.map(fact => `${fact.phase}:${fact.outcome}@${fact.duration_ms}ms/dirs=${fact.credential_dirs}`).join(",")}`);