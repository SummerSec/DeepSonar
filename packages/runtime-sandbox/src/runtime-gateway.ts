/**
 * Scheduler-owned Model Gateway sidecar (#162).
 * OpenSandbox attaches to this proxy.
 */
import { createHash, randomUUID } from "node:crypto";
import { DEEPSONAR_GATEWAY_PROXY_HOST } from "./runtime-shared.js";
import { warnSwallowedError } from "./safe-error-log.js";
import {
  docker as defaultDocker,
  dockerApiJson as defaultDockerApiJson,
  dockerTimed as defaultDockerTimed,
  isDeepsonarGatewayNetwork,
  isDeepsonarRestrictedNetwork,
  isNoSuchContainerError,
} from "./runtime-docker.js";

type DockerCli = typeof defaultDocker;
type DockerTimedCli = typeof defaultDockerTimed;
type DockerApiCli = typeof defaultDockerApiJson;

let docker: DockerCli = defaultDocker;
let dockerTimed: DockerTimedCli = defaultDockerTimed;
let dockerApiJson: DockerApiCli = defaultDockerApiJson;

export const DEEPSONAR_RESTRICTED_NETWORK = "deepsonar-restricted";
export const DEEPSONAR_GATEWAY_NETWORK = "deepsonar-sandbox-gateway";
export const RESTRICTED_NETWORK = DEEPSONAR_RESTRICTED_NETWORK;
export const GATEWAY_NETWORK = DEEPSONAR_GATEWAY_NETWORK;
export const GATEWAY_PROXY = DEEPSONAR_GATEWAY_PROXY_HOST;
let restrictedNetworkReady: Promise<void> | null = null;
let gatewayNetworkReady: Promise<void> | null = null;
let gatewayProxyReady: Promise<{ containerId: string; createOwner: string | null }> | null = null;
export const GATEWAY_PROXY_SCRIPT = String.raw`
const http = require("node:http");
const https = require("node:https");
const upstream = new URL(process.env.DEEPSONAR_GATEWAY_UPSTREAM);
const prefix = upstream.pathname.replace(/\/$/, "");
const controlPrefix = "/control/v1";
const trafficAuditPathRe = /^\/internal\/traffic-audit\/v1\/attempts\/[0-9a-fA-F-]{36}\/(attach|ingest|blobs)$/;
// Unix socket upstream (#685): no DNS lookup, so multi-homed nameserver races
// cannot misroute or fail the Scheduler hop.
const socketPath = process.env.DEEPSONAR_GATEWAY_UPSTREAM_SOCKET || "";
const client = socketPath ? http : upstream.protocol === "https:" ? https : http;
const hopHeaders = new Set(["connection", "keep-alive", "proxy-connection", "proxy-authenticate",
  "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade"]);
const forbiddenTrailers = new Set([...hopHeaders, "host", "content-length", "content-encoding",
  "content-type", "content-range", "authorization", "www-authenticate", "cookie", "set-cookie",
  "cache-control", "expect", "range", "max-forwards", "location", "retry-after", "vary"]);
const fieldName = /^[!#$%&'*+.^_\x60|~0-9a-z-]+$/i;
function tokens(value) {
  return String(value || "").split(",").map(name => name.trim().toLowerCase()).filter(Boolean);
}
function connectionFields(source) {
  return new Set([...hopHeaders, ...tokens(source.headers.connection)]);
}
function forwardHeaders(source, removed, allowTrailers) {
  const result = Object.create(null);
  for (const [name, value] of Object.entries(source.headers)) if (!removed.has(name)) result[name] = value;
  if (allowTrailers && result["content-length"] === undefined) {
    const names = tokens(source.headers.trailer).filter(name => fieldName.test(name)
      && !removed.has(name) && !forbiddenTrailers.has(name));
    if (names.length) result.trailer = [...new Set(names)].join(", ");
  }
  return result;
}
function forwardTrailers(source, target, removed, allowed) {
  if (!allowed) return;
  const pairs = [];
  for (let i = 0; i < source.rawTrailers.length; i += 2) {
    const name = source.rawTrailers[i], lower = name.toLowerCase();
    if (fieldName.test(name) && !removed.has(lower) && !forbiddenTrailers.has(lower)) pairs.push([name, source.rawTrailers[i + 1]]);
  }
  if (pairs.length) target.addTrailers(pairs);
}
function supportedTransferCoding(source) {
  return source.headers["transfer-encoding"] === undefined
    || String(source.headers["transfer-encoding"]).trim().toLowerCase() === "chunked";
}
// #1262: the sidecar had no access log, so "did this Job reach me?" was
// unanswerable. Logs are diagnostic only: the template follows the actual routing
// branch (gateway path, control path, or a local reject), and the outcome says
// which of the three things happened — local reject, upstream status, or an
// aborted connection. Nothing is inferred from a possibly-unset statusCode.
const GATEWAY_TEMPLATES = [
  [/\/_settlement\/[0-9a-fA-F-]{36}$/, "/_settlement/:id"],
  [/\/_allowance$/, "/_allowance"],
  [/\/(?:v1\/)?(?:messages|chat\/completions|responses|completions)$/, "/model-request"],
];
function relativeTemplate(relative) {
  for (const [pattern, template] of GATEWAY_TEMPLATES) if (pattern.test(relative)) return template;
  return "/other";
}
function controlTemplate(relative) {
  if (/^\/jobs\/[^/]+\/[^/]+$/.test(relative)) return "/jobs/:job/:operation";
  if (/^\/jobs\/[^/]+\//.test(relative)) return "/jobs/:job/:operation/…";
  return "/other";
}
// #1262: per-request logs are bounded in-process so a busy proxy cannot grow the
// host disk without limit. Settlement queries get their OWN reserved budget: the
// failures worth diagnosing must never be the lines dropped by ordinary traffic.
// Caps and the window are fixed defaults; the env knobs below exist so a
// regression can prove the window logic without depending on wall-clock timing
// (DEEPSONAR_GATEWAY_LOG_CLOCK_STEP_MS advances a virtual clock per log line and
// is meant for tests only). Host log rotation is still required — this only caps
// the writer.
function logSetting(name, fallback, min, max) {
  const raw = Number(process.env[name]);
  return Number.isSafeInteger(raw) && raw >= min && raw <= max ? raw : fallback;
}
const LOG_WINDOW_MS = logSetting("DEEPSONAR_GATEWAY_LOG_WINDOW_MS", 60000, 50, 3600000);
const LOG_MAX_PER_WINDOW = logSetting("DEEPSONAR_GATEWAY_LOG_MAX", 240, 1, 100000);
const LOG_SETTLEMENT_MAX_PER_WINDOW = logSetting("DEEPSONAR_GATEWAY_LOG_SETTLEMENT_MAX", 240, 1, 100000);
const LOG_CLOCK_STEP_MS = logSetting("DEEPSONAR_GATEWAY_LOG_CLOCK_STEP_MS", 0, 0, 3600000);
const logCounts = { ordinary: 0, settlement: 0 };
const logDropped = { ordinary: 0, settlement: 0 };
let logWindowStart = 0;
let logExhaustedReported = false;
let virtualClock = 0;
function logNow() {
  if (LOG_CLOCK_STEP_MS > 0) { virtualClock += LOG_CLOCK_STEP_MS; return virtualClock; }
  return Date.now();
}
function logLineRaw(text) { process.stdout.write(text + "\n"); }
function logReset(now) {
  logWindowStart = now;
  logCounts.ordinary = 0; logCounts.settlement = 0;
  logDropped.ordinary = 0; logDropped.settlement = 0;
  logExhaustedReported = false;
}
function logRollover(now) {
  if (logWindowStart === 0) { logReset(now); return; }
  if (now - logWindowStart < LOG_WINDOW_MS) return;
  if (logDropped.ordinary || logDropped.settlement) {
    logLineRaw("[gateway-proxy] log-budget dropped ordinary=" + logDropped.ordinary
      + " settlement=" + logDropped.settlement);
  }
  logReset(now);
}
function logLine(text, bucket) {
  const now = logNow();
  logRollover(now);
  const limit = bucket === "settlement" ? LOG_SETTLEMENT_MAX_PER_WINDOW : LOG_MAX_PER_WINDOW;
  if (logCounts[bucket] >= limit) {
    logDropped[bucket]++;
    // Report the first drop immediately: an operator must not have to wait for a
    // rollover (or for another request) to learn that lines are being dropped.
    if (!logExhaustedReported) {
      logExhaustedReported = true;
      logLineRaw("[gateway-proxy] log-budget exhausted ordinary=" + LOG_MAX_PER_WINDOW
        + " settlement=" + LOG_SETTLEMENT_MAX_PER_WINDOW);
    }
    return;
  }
  logCounts[bucket]++;
  logLineRaw(text);
}
const server = http.createServer((req, res) => {
  const incoming = new URL(req.url || "/", "http://proxy.local");
  const startedAt = Date.now();
  if (incoming.pathname === "/_deepsonar_health") {
    res.writeHead(200).end("ok");
    return;
  }
  const isGatewayPath = incoming.pathname === prefix || incoming.pathname.startsWith(prefix + "/");
  const isControlPath = incoming.pathname === controlPrefix || incoming.pathname.startsWith(controlPrefix + "/");
  const trafficAuditMatch = req.method === "POST" ? trafficAuditPathRe.exec(incoming.pathname) : null;
  const isTrafficAuditPath = Boolean(trafficAuditMatch);
  // #1262: template mirrors the branch that is actually taken, so a path rejected
  // locally can never look like a forwarded gateway path.
  const template = isGatewayPath
    ? prefix + relativeTemplate(incoming.pathname.slice(prefix.length))
    : isControlPath ? controlPrefix + controlTemplate(incoming.pathname.slice(controlPrefix.length))
      : isTrafficAuditPath ? "/internal/traffic-audit/v1/attempts/:attempt/" + trafficAuditMatch[1]
        : "/unrouted";
  // #1262: two independent facts are logged — the upstream HTTP status (once
  // headers arrive) and whether the response actually finished. A close after the
  // headers but before the body ends is "incomplete", never a plain 200.
  let phase = "aborted";
  let upstreamStatus = null;
  let completed = false;
  // A settlement query that answers with an error is exactly the line an operator
  // needs, so it is charged to the reserved budget instead of the ordinary one.
  // A settlement query stays on the reserved bucket even when it is rejected
  // locally for a missing /gateway prefix — that is exactly the shape a broken
  // client produces, and it must not be drowned by ordinary traffic.
  const bucket = template.endsWith("/_settlement/:id") || /\/_settlement\/[0-9a-fA-F-]{36}$/.test(incoming.pathname)
    ? "settlement" : "ordinary";
  res.once("finish", () => { if (res.writableFinished) completed = true; });
  res.once("close", () => {
    const outcome = phase !== "upstream" ? phase
      : upstreamStatus === null ? "aborted"
        : upstreamStatus + (res.writableFinished && completed ? " complete" : " incomplete");
    logLine("[gateway-proxy] " + req.method + " " + template + " -> " + outcome
      + " " + (Date.now() - startedAt) + "ms", bucket);
  });
  // The sidecar is intentionally a fixed-path forwarder. It exposes the
  // existing model Gateway, Job-scoped control API, and sidecar traffic-audit
  // ingest endpoints only; arbitrary proxying, CONNECT, and other Scheduler
  // routes remain unavailable.
  if (!isGatewayPath && !isControlPath && !isTrafficAuditPath) {
    phase = "local-reject";
    res.writeHead(404).end("not found");
    return;
  }
  if (!supportedTransferCoding(req)) {
    phase = "local-reject";
    req.resume();
    res.writeHead(400).end("unsupported transfer coding");
    return;
  }
  const requestRemoved = connectionFields(req);
  const headers = forwardHeaders(req, requestRemoved, req.headers["transfer-encoding"] !== undefined);
  headers.host = upstream.host;
  // IncomingMessage has decoded chunk framing. Reframe GET/HEAD bodies too:
  // ClientRequest does not automatically choose chunked for those methods.
  if (headers["content-length"] === undefined && (req.headers["transfer-encoding"] !== undefined
    || req.headers["content-length"] !== undefined)) headers["transfer-encoding"] = "chunked";
  let replyStarted = false;
  const fail = () => {
    // Once an upstream status arrived, the interesting fact is that the response
    // body never completed; overwriting it with upstream-error would hide that.
    if (upstreamStatus === null) phase = "upstream-error";
    if (res.headersSent || res.destroyed) {
      res.destroy();
      return;
    }
    res.writeHead(502).end("gateway unavailable");
  };
  const destination = socketPath
    ? { socketPath }
    : {
      protocol: upstream.protocol,
      hostname: upstream.hostname,
      port: upstream.port || (upstream.protocol === "https:" ? 443 : 80),
    };
  const target = client.request({
    ...destination,
    method: req.method,
    path: incoming.pathname + incoming.search,
    headers,
  }, (reply) => {
    replyStarted = true;
    reply.on("error", fail);
    if (!supportedTransferCoding(reply)) {
      reply.destroy();
      fail();
      return;
    }
    const responseRemoved = connectionFields(reply);
    const status = reply.statusCode || 502;
    phase = "upstream";
    upstreamStatus = status;
    // Early upstream error while client is still streaming the request body:
    // stop pushing bytes into the closed upstream socket and mark this hop close
    // so Node flushes the upstream status (e.g. 413/401) instead of turning
    // upstream EPIPE into a truncated response or 502.
    if (!req.complete && status >= 400) {
      req.unpipe(target);
      req.pause();
      res.shouldKeepAlive = false;
    }
    const bodyAllowed = req.method !== "HEAD" && status !== 204 && status !== 304 && status >= 200;
    const trailersAllowed = bodyAllowed && req.httpVersionMajor === 1 && req.httpVersionMinor >= 1;
    const responseHeaders = forwardHeaders(reply, responseRemoved, trailersAllowed);
    // Node generates this hop's Connection/Keep-Alive and response framing.
    res.writeHead(status, responseHeaders);
    reply.on("end", () => {
      if (res.destroyed) return;
      forwardTrailers(reply, res, responseRemoved, trailersAllowed && responseHeaders["content-length"] === undefined);
      res.end();
    });
    reply.pipe(res, { end: false });
  });
  target.on("error", () => {
    // Write-side EPIPE/ECONNRESET after upstream already delivered response headers
    // (early reject + close) must not destroy the in-flight response to the client.
    if (replyStarted) {
      req.unpipe(target);
      return;
    }
    fail();
  });
  target.on("upgrade", (_reply, socket) => { socket.destroy(); fail(); });
  const abort = () => {
    if (replyStarted && res.writableFinished) return;
    target.destroy();
    res.destroy();
  };
  req.on("error", abort);
  req.on("aborted", abort);
  res.on("close", () => { if (!res.writableFinished) target.destroy(); });
  req.on("end", () => {
    if (target.destroyed || (replyStarted && upstreamStatus !== null && upstreamStatus >= 400)) return;
    forwardTrailers(req, target, requestRemoved, headers["transfer-encoding"] === "chunked");
    target.end();
  });
  req.pipe(target, { end: false });
  target.flushHeaders();
});
server.on("connect", (_req, socket) => socket.destroy());
server.listen(3100, "0.0.0.0");
`;

export const GATEWAY_PROXY_REVISION = createHash("sha256")
  .update(GATEWAY_PROXY_SCRIPT)
  .digest("hex")
  .slice(0, 16);

export const DEFAULT_GATEWAY_CREATE_TIMEOUT_MS = 600_000;

/** Socket file name inside the shared upstream volume (#685). */
export const GATEWAY_UPSTREAM_SOCKET_NAME = "scheduler.sock";
/** Mount point of the upstream volume in both Scheduler and the managed proxy. */
export const DEFAULT_GATEWAY_UPSTREAM_SOCKET_DIR = "/run/deepsonar-gateway";

/**
 * Bridge deployments keep Scheduler on the business network only (#685). The
 * managed proxy reaches it through a Unix socket on a shared named volume
 * instead of a service name, so no DNS answer from any sandbox-side network
 * can decide where the Gateway hop lands.
 */
export type GatewayUpstreamSocket = {
  /** Docker/Podman named volume shared by Scheduler and the proxy. */
  volume: string;
  /** Absolute mount directory (same path in both containers). */
  dir: string;
};

export function gatewayUpstreamSocketPath(socket: GatewayUpstreamSocket): string {
  return `${socket.dir}/${GATEWAY_UPSTREAM_SOCKET_NAME}`;
}

/** Read the socket upstream from env; unset volume keeps the URL upstream (host mode). */
export function gatewayUpstreamSocketFromEnv(env: NodeJS.ProcessEnv = process.env): GatewayUpstreamSocket | null {
  const volume = env.DEEPSONAR_GATEWAY_UPSTREAM_SOCKET_VOLUME?.trim() ?? "";
  if (!volume) return null;
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(volume)) {
    throw new Error(`DEEPSONAR_GATEWAY_UPSTREAM_SOCKET_VOLUME 不是合法卷名: ${volume}`);
  }
  const rawDir = env.DEEPSONAR_GATEWAY_UPSTREAM_SOCKET_DIR?.trim() || DEFAULT_GATEWAY_UPSTREAM_SOCKET_DIR;
  let dirEnd = rawDir.length;
  while (dirEnd > 0 && rawDir.charCodeAt(dirEnd - 1) === 47) dirEnd -= 1;
  const dir = dirEnd === rawDir.length ? rawDir : rawDir.slice(0, dirEnd);
  if (!/^\/[A-Za-z0-9_./-]+$/.test(dir) || dir.split("/").includes("..")) {
    throw new Error(`DEEPSONAR_GATEWAY_UPSTREAM_SOCKET_DIR 必须是绝对路径: ${rawDir}`);
  }
  return { volume, dir };
}

/** Label hash; URL-only upstreams keep the pre-#685 value so they are not churned. */
export function gatewayUpstreamHash(upstreamUrl: string, socket: GatewayUpstreamSocket | null): string {
  const material = socket ? `${upstreamUrl}\0unix:${socket.volume}:${socket.dir}` : upstreamUrl;
  return createHash("sha256").update(material).digest("hex").slice(0, 16);
}

export function gatewayCreateTimeoutMs(
  env: NodeJS.ProcessEnv = process.env,
  fallbackMs = DEFAULT_GATEWAY_CREATE_TIMEOUT_MS,
): number {
  const raw = Number(env.DEEPSONAR_GATEWAY_CREATE_TIMEOUT_SEC);
  return Number.isFinite(raw) && raw > 0 ? raw * 1000 : fallbackMs;
}

export function gatewayProxyReuseAction(input: {
  managed: string;
  upstreamHash: string;
  revision: string;
  running: string;
  status?: string;
}, expectedUpstreamHash: string): "reuse" | "start" | "replace" | "reject" {
  if (input.managed !== "true") return "reject";
  if (input.upstreamHash !== expectedUpstreamHash || input.revision !== GATEWAY_PROXY_REVISION) return "replace";
  if (input.status === "created") return "replace";
  return input.running === "true" ? "reuse" : "start";
}

export type GatewayLeftoverStatus = "created" | "running" | "exited" | "missing";

export function shouldRemoveGatewayLeftover(input: {
  managed: string;
  createOwner: string;
  expectedCreateOwner: string | null;
  status: GatewayLeftoverStatus;
  healthy: boolean;
}): boolean {
  if (input.managed !== "true" || !input.expectedCreateOwner || input.createOwner !== input.expectedCreateOwner) return false;
  if (input.status === "missing") return false;
  if (input.healthy && input.status === "running") return false;
  return true;
}

export function gatewayLeftoverRemovalTarget(
  input: Parameters<typeof shouldRemoveGatewayLeftover>[0] & { id: string },
): string | null {
  return input.id && shouldRemoveGatewayLeftover(input) ? input.id : null;
}

/**
 * Docker internal bridge 不做外网 NAT；模型请求由另一个固定目标 sidecar 转发。
 * 网络是宿主级共享资源，创建操作幂等，并发首次 provision 共用同一 Promise。
 *
 * Inspect/create go through the Engine HTTP API so Podman rootless works:
 * `docker network inspect --format …` dies on IPAM Gateway="<nil>" (ParseAddr).
 */
async function ensureRestrictedNetwork(): Promise<void> {
  restrictedNetworkReady ??= (async () => {
    const validate = async () => {
      const net = await dockerApiJson(`/networks/${encodeURIComponent(RESTRICTED_NETWORK)}`) as Record<string, unknown>;
      if (!isDeepsonarRestrictedNetwork(net)) {
        throw new Error(`Docker 网络 ${RESTRICTED_NETWORK} 存在但不是 DEEPSONAR 管理的 internal bridge`);
      }
    };
    try {
      await validate();
      return;
    } catch {
      try {
        await dockerApiJson("/networks/create", {
          method: "POST",
          body: {
            Name: RESTRICTED_NETWORK,
            Driver: "bridge",
            Internal: true,
            Labels: { "deepsonar.managed": "true" },
          },
        });
      } catch (createError) {
        const msg = createError instanceof Error ? createError.message : String(createError);
        // Already exists (409) — re-validate below. Other errors: try CLI create once.
        if (!/\b409\b|already exists|Conflict/i.test(msg)) {
          await docker(
            "network", "create", "--driver", "bridge", "--internal",
            "--label", "deepsonar.managed=true", RESTRICTED_NETWORK,
          ).catch(async (cliError) => {
            await validate().catch(() => {
              throw cliError instanceof Error ? cliError : createError;
            });
          });
        }
      }
      await validate();
    }
  })();
  return restrictedNetworkReady;
}

/** Create/validate the shared non-internal bridge used by egress sandboxes. */
async function ensureGatewayNetwork(): Promise<void> {
  gatewayNetworkReady ??= (async () => {
    const validate = async () => {
      const net = await dockerApiJson(`/networks/${encodeURIComponent(GATEWAY_NETWORK)}`) as Record<string, unknown>;
      if (!isDeepsonarGatewayNetwork(net)) throw new Error(`Docker network ${GATEWAY_NETWORK} is not a managed NAT bridge`);
    };
    try {
      await validate();
      return;
    } catch {
      try {
        await dockerApiJson("/networks/create", {
          method: "POST",
          body: { Name: GATEWAY_NETWORK, Driver: "bridge", Internal: false, Labels: { "deepsonar.managed": "true" } },
        });
      } catch (createError) {
        const msg = createError instanceof Error ? createError.message : String(createError);
        if (!/\b409\b|already exists|Conflict/i.test(msg)) {
          await docker("network", "create", "--driver", "bridge", "--label", "deepsonar.managed=true", GATEWAY_NETWORK)
            .catch(async (cliError) => {
              await validate().catch(() => { throw cliError instanceof Error ? cliError : createError; });
            });
        }
      }
      await validate();
    }
  })();
  return gatewayNetworkReady;
}

/**
 * internal bridge 不能直达 Docker Desktop 宿主。共享 sidecar 同时连普通 bridge 和
 * internal bridge，但代码只允许把 /gateway 路径转发到唯一上游，不提供 CONNECT 或任意目标代理。
 *
 * 返回 sidecar 在 restricted 网上的 IPv4，供沙箱 /etc/hosts 注入（Docker 走引擎
 * exec，见 #423）：rootless Podman 的 internal bridge 常无嵌入式 DNS，容器名
 * `deepsonar-gateway-proxy` 解析失败会表现为 Claude Code
 * `Unable to connect to API (ENOTIMP)` / curl Could not resolve host。
 */
async function inspectGatewayProxy(): Promise<{
  exists: boolean;
  id: string;
  managed: string;
  upstreamHash: string;
  revision: string;
  createOwner: string;
  running: string;
  status: string;
}> {
  const id = await docker("ps", "-a", "--filter", `name=^/${GATEWAY_PROXY}$`, "--format", "{{.ID}}");
  if (!id) {
    return { exists: false, id: "", managed: "", upstreamHash: "", revision: "", createOwner: "", running: "false", status: "missing" };
  }
  const state = await docker(
    "inspect", "--format",
    "{{index .Config.Labels \"deepsonar.managed\"}}|{{index .Config.Labels \"deepsonar.gateway-upstream\"}}|{{index .Config.Labels \"deepsonar.gateway-revision\"}}|{{index .Config.Labels \"deepsonar.gateway-create-owner\"}}|{{.State.Running}}|{{.State.Status}}",
    id,
  );
  const [managed, configuredHash, revision, createOwner, running, status] = state.split("|");
  return {
    exists: true,
    id,
    managed: managed ?? "",
    upstreamHash: configuredHash ?? "",
    revision: revision ?? "",
    createOwner: createOwner ?? "",
    running: running ?? "false",
    status: status ?? "",
  };
}

function leftoverStatusOf(inspected: { exists: boolean; running: string; status: string }): GatewayLeftoverStatus {
  if (!inspected.exists || inspected.status === "missing") return "missing";
  if (inspected.status === "created") return "created";
  if (inspected.running === "true" || inspected.status === "running") return "running";
  return "exited";
}

export async function cleanupUnhealthyManagedGateway(input: { expectedCreateOwner: string | null }): Promise<void> {
  const inspected = await inspectGatewayProxy().catch(() => ({
    exists: false, id: "", managed: "", upstreamHash: "", revision: "", createOwner: "", running: "false", status: "missing",
  }));
  const removalTarget = gatewayLeftoverRemovalTarget({
    id: inspected.id,
    managed: inspected.managed,
    createOwner: inspected.createOwner,
    expectedCreateOwner: input.expectedCreateOwner,
    status: leftoverStatusOf(inspected),
    healthy: inspected.running === "true" && inspected.status === "running",
  });
  if (!removalTarget) return;
  try {
    await docker("rm", "-f", removalTarget);
    gatewayProxyReady = null;
  } catch {
    // 下一次 ensure 会重新 inspect；删除失败时保留当前状态，避免并发重复创建。
  }
}

export async function ensureGatewayProxy(
  upstreamUrl: string,
  image: string,
  options: { createTimeoutMs?: number; signal?: AbortSignal; upstreamSocket?: GatewayUpstreamSocket | null } = {},
): Promise<{ gatewayIp: string; restrictedIp: string; createOwner: string | null }> {
  const run = async () => {
    const upstreamSocket = options.upstreamSocket === undefined ? gatewayUpstreamSocketFromEnv() : options.upstreamSocket;
    await ensureGatewayNetwork();
    await ensureRestrictedNetwork();
    const parsed = new URL(upstreamUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error(`Gateway sidecar 不支持上游协议: ${parsed.protocol}`);
    }
    if (!parsed.pathname.startsWith("/gateway")) {
      throw new Error("Gateway sidecar 上游 URL 必须以 /gateway 为路径");
    }
    if (upstreamSocket && parsed.protocol !== "http:") {
      throw new Error("Gateway sidecar 的 Unix socket 上游只支持 http:");
    }
    const upstreamHash = gatewayUpstreamHash(upstreamUrl, upstreamSocket);
    const inspected = await inspectGatewayProxy();
    let exists = inspected.exists;
    let containerId = inspected.id;
    let createOwner: string | null = null;
    if (exists) {
      const action = gatewayProxyReuseAction({
        managed: inspected.managed,
        upstreamHash: inspected.upstreamHash,
        revision: inspected.revision,
        running: inspected.running,
        status: inspected.status,
      }, upstreamHash);
      if (action === "reject") throw new Error(`${GATEWAY_PROXY} 不是 DeepSonar 受管容器，拒绝接管`);
      if (action === "replace") {
        await docker("rm", "-f", inspected.id);
        exists = false;
        containerId = "";
      } else if (action === "start") {
        await docker("start", inspected.id);
      }
    }
    if (!exists) {
      createOwner = randomUUID();
      try {
        containerId = await dockerTimed(options.createTimeoutMs ?? gatewayCreateTimeoutMs(), [
          "run", "-d", "--name", GATEWAY_PROXY, "--restart", "unless-stopped",
          "--network", GATEWAY_NETWORK, "--add-host", "host.docker.internal:host-gateway",
          "--label", "deepsonar.managed=true",
          "--label", `deepsonar.gateway-upstream=${upstreamHash}`,
          "--label", `deepsonar.gateway-revision=${GATEWAY_PROXY_REVISION}`,
          "--label", `deepsonar.gateway-create-owner=${createOwner}`,
          "-e", `DEEPSONAR_GATEWAY_UPSTREAM=${upstreamUrl}`,
          // Read-only: the proxy only connects; it can never replace Scheduler's socket.
          ...(upstreamSocket
            ? [
              "-v", `${upstreamSocket.volume}:${upstreamSocket.dir}:ro`,
              "-e", `DEEPSONAR_GATEWAY_UPSTREAM_SOCKET=${gatewayUpstreamSocketPath(upstreamSocket)}`,
            ]
            : []),
          "--entrypoint", "node", image, "-e", GATEWAY_PROXY_SCRIPT,
        ], options.signal);
      } catch (error) {
        await cleanupUnhealthyManagedGateway({ expectedCreateOwner: createOwner });
        throw error;
      }
    }
    const inspect = JSON.parse(await docker("inspect", "--format", "{{json .NetworkSettings.Networks}}", containerId)) as Record<string, unknown>;
    if (!(GATEWAY_NETWORK in inspect)) {
      await docker("network", "connect", "--alias", GATEWAY_PROXY, GATEWAY_NETWORK, containerId).catch(async () => {
        await docker("network", "connect", GATEWAY_NETWORK, containerId).catch((err) => warnSwallowedError("runtime-gateway", "fallback_network_connect", err));
        const refreshed = JSON.parse(await docker("inspect", "--format", "{{json .NetworkSettings.Networks}}", containerId)) as Record<string, unknown>;
        if (!(GATEWAY_NETWORK in refreshed)) throw new Error(`${GATEWAY_PROXY} could not join ${GATEWAY_NETWORK}`);
      });
    }
    if (!(RESTRICTED_NETWORK in inspect)) {
      try {
        await docker("network", "connect", "--alias", GATEWAY_PROXY, RESTRICTED_NETWORK, containerId);
      } catch {
        await docker("network", "connect", RESTRICTED_NETWORK, containerId);
      }
    }
    let ready = false;
    for (let i = 0; i < 20; i++) {
      try {
        await docker(
          "exec", containerId, "node", "-e",
          "fetch('http://127.0.0.1:3100/_deepsonar_health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))",
        );
        ready = true;
        break;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    }
    if (!ready) {
      await cleanupUnhealthyManagedGateway({ expectedCreateOwner: createOwner });
      throw new Error(`${GATEWAY_PROXY} 启动后未通过健康检查`);
    }
    return { containerId, createOwner };
  };
  const startReady = () => {
    if (!gatewayProxyReady) {
      gatewayProxyReady = run().catch((error) => {
        gatewayProxyReady = null;
        throw error;
      });
    }
    return gatewayProxyReady;
  };
  const readCachedIps = async (readyGateway: { containerId: string; createOwner: string | null }) => {
    const nets = JSON.parse(await docker("inspect", "--format", "{{json .NetworkSettings.Networks}}", readyGateway.containerId)) as Record<
      string,
      { IPAddress?: string }
    >;
    const gatewayIp = nets[GATEWAY_NETWORK]?.IPAddress?.trim();
    const ip = nets[RESTRICTED_NETWORK]?.IPAddress?.trim();
    if (!gatewayIp) throw new Error(`${GATEWAY_PROXY} is not attached to ${GATEWAY_NETWORK}`);
    if (!ip) throw new Error(`${GATEWAY_PROXY} 未接入 ${RESTRICTED_NETWORK} 或缺少 IPv4`);
    return { gatewayIp, restrictedIp: ip, createOwner: readyGateway.createOwner };
  };
  const cached = startReady();
  try {
    return await readCachedIps(await cached);
  } catch (error) {
    if (!isNoSuchContainerError(error)) throw error;
    if (gatewayProxyReady === cached) gatewayProxyReady = null;
    return await readCachedIps(await startReady());
  }
}

export async function preheatManagedGateway(input: {
  upstreamUrl: string;
  image: string;
  createTimeoutMs?: number;
}): Promise<void> {
  await ensureGatewayProxy(input.upstreamUrl, input.image, { createTimeoutMs: input.createTimeoutMs });
}

const IPV4_OCTET_RE = /^(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;

export function isValidIpv4(value: string): boolean {
  const parts = value.split(".");
  return parts.length === 4 && parts.every((part) => IPV4_OCTET_RE.test(part));
}

export function isNetworkEndpointAlreadyExistsError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /endpoint(?:\s+with\s+name\s+[^\r\n]+?)?\s+already\s+exists\s+in\s+network/i.test(message);
}

/** Attach the path-filtering sidecar to an OpenSandbox egress network and return its IPv4. */
export async function bindGatewayProxyToOpenSandboxNetwork(input: {
  sandboxId: string;
  upstreamUrl: string;
  image: string;
  signal?: AbortSignal;
}): Promise<{ hostname: string; ip: string }> {
  await ensureGatewayProxy(input.upstreamUrl, input.image, { signal: input.signal });
  const sandboxName = `sandbox-${input.sandboxId}`;
  const egressName = `sandbox-egress-${input.sandboxId}`;
  let peer = egressName;
  try {
    await docker("inspect", "--format", "{{.Id}}", egressName);
  } catch {
    const mode = (await docker("inspect", "--format", "{{.HostConfig.NetworkMode}}", sandboxName)).trim();
    peer = mode.startsWith("container:") ? mode.slice("container:".length) : sandboxName;
  }
  const peerNets = JSON.parse(await docker("inspect", "--format", "{{json .NetworkSettings.Networks}}", peer)) as Record<
    string,
    { IPAddress?: string }
  >;
  const networkName = Object.keys(peerNets).find((name) => {
    const candidate = peerNets[name]?.IPAddress?.trim() ?? "";
    return candidate.length > 0 && isValidIpv4(candidate);
  });
  if (!networkName) throw new Error("OpenSandbox sandbox has no IPv4 network for Gateway proxy");
  const proxyId = (await docker("inspect", "--format", "{{.Id}}", GATEWAY_PROXY)).trim();
  const proxyNets = JSON.parse(await docker("inspect", "--format", "{{json .NetworkSettings.Networks}}", proxyId)) as Record<
    string,
    { IPAddress?: string }
  >;
  let endpointAlreadyExistsError: unknown = null;
  if (!(networkName in proxyNets)) {
    try {
      await docker("network", "connect", "--alias", GATEWAY_PROXY, networkName, proxyId);
    } catch {
      try {
        await docker("network", "connect", networkName, proxyId);
      } catch (connectError) {
        if (!isNetworkEndpointAlreadyExistsError(connectError)) throw connectError;
        endpointAlreadyExistsError = connectError;
      }
    }
  }
  if (endpointAlreadyExistsError) {
    let currentProxyId: string;
    try {
      currentProxyId = (await docker("inspect", "--format", "{{.Id}}", GATEWAY_PROXY)).trim();
    } catch (inspectError) {
      throw new Error(
        `${GATEWAY_PROXY} endpoint already exists on ${networkName}, and re-inspecting proxy identity failed: ${inspectError instanceof Error ? inspectError.message : String(inspectError)}`,
        { cause: endpointAlreadyExistsError },
      );
    }
    if (!currentProxyId || currentProxyId !== proxyId) {
      throw new Error(
        `${GATEWAY_PROXY} endpoint already exists on ${networkName}, but container identity changed (expected=${proxyId.slice(0, 12)}, actual=${currentProxyId.slice(0, 12) || "missing"})`,
        { cause: endpointAlreadyExistsError },
      );
    }
  }
  const refreshed = JSON.parse(await docker("inspect", "--format", "{{json .NetworkSettings.Networks}}", proxyId)) as Record<
    string,
    { IPAddress?: string }
  >;
  const ip = refreshed[networkName]?.IPAddress?.trim() ?? "";
  if (!ip || !isValidIpv4(ip)) {
    const detail = endpointAlreadyExistsError
      ? `${GATEWAY_PROXY} endpoint already exists on ${networkName}, but expected container ${proxyId.slice(0, 12)} has no valid IPv4 (observed=${ip || "empty"})`
      : `${GATEWAY_PROXY} missing valid IPv4 on ${networkName}`;
    throw new Error(detail, endpointAlreadyExistsError ? { cause: endpointAlreadyExistsError } : undefined);
  }
  return { hostname: GATEWAY_PROXY, ip };
}

export function setGatewayDockerForTests(next: {
  docker?: DockerCli;
  dockerTimed?: DockerTimedCli;
  dockerApiJson?: DockerApiCli;
} | null = null): void {
  docker = next?.docker ?? defaultDocker;
  dockerTimed = next?.dockerTimed ?? defaultDockerTimed;
  dockerApiJson = next?.dockerApiJson ?? defaultDockerApiJson;
}

export function resetManagedGatewayStateForTests(): void {
  gatewayProxyReady = null;
  restrictedNetworkReady = null;
  gatewayNetworkReady = null;
  setGatewayDockerForTests();
}
