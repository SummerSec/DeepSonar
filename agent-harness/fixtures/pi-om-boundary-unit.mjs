// Unit doubles for the wrapper's boundary. These are NOT the real-plugin RPC
// acceptance fixture (pi-om-real-rpc.mjs); no memory algorithm is reproduced.
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { FROZEN_CONFIG } from "./pi-om-config.mjs";

const doubleSource = `
import { readFileSync } from "node:fs";
import { join } from "node:path";
export class Runtime {
  ensureConfig(cwd) {
    this.config = JSON.parse(readFileSync(join(process.env.PI_CODING_AGENT_DIR, "settings.json"), "utf8"))["observational-memory"];
    this.cwd = cwd;
  }
  launchConsolidationTask(_ctx, work) { return work().catch(() => {}); }
}
export function createAssistantMessageEventStream() {
  const queue = []; let done = false; let wake;
  return { push(event) { queue.push(event); wake?.(); }, end() { done = true; wake?.(); },
    async *[Symbol.asyncIterator]() { while (!done || queue.length) {
      if (queue.length) yield queue.shift(); else await new Promise((resolve) => { wake = resolve; });
    } } };
}
export function streamSimple() { throw new Error("unit must supply an explicit stream"); }
export default function plugin(pi) {
  const runtime = new Runtime();
  pi.on("agent_start", (_event, ctx) => {
    runtime.ensureConfig(ctx.cwd);
    pi.capturedConfig = runtime.config;
    void runtime.launchConsolidationTask(ctx, async () => {
      const model = ctx.modelRegistry.find(runtime.config.model.provider, runtime.config.model.id);
      await ctx.modelRegistry.getApiKeyAndHeaders(model);
      for await (const event of ctx.modelRegistry.streamSimple(model, pi.workerContext ?? {}, {})) {
        if (event.type === "error") throw new Error(event.error.errorMessage);
      }
      pi.appendEntry("om.observations.recorded", { observations: [] });
    });
  });
  pi.on("session_before_compact", () => ({ compaction: { summary: "unit OM summary" } }));
  pi.registerTool({ name: "recall", execute: async () => pi.recallResult,
    renderResult: (result) => result });
  pi.registerCommand("om:view", { handler: () => { throw new Error("clipboard must never run"); } });
}
`;

export async function loadGovernedBoundary() {
  const doubleUrl = `data:text/javascript;base64,${Buffer.from(doubleSource).toString("base64")}`;
  const readerSource = stripTypeScriptTypes(readFileSync(new URL("../../packages/runtime-sandbox/src/private-credential-reader.ts", import.meta.url), "utf8"));
  const readerUrl = `data:text/javascript;base64,${Buffer.from(readerSource).toString("base64")}`;
  const { PRIVATE_CREDENTIAL_READER_SOURCE } = await import(readerUrl);
  const runtimeReaderUrl = `data:text/javascript;base64,${Buffer.from(PRIVATE_CREDENTIAL_READER_SOURCE).toString("base64")}`;
  // #1476：重试次数配置是独立模块，这里同样内联，避免相对导入在 data: 模块里无法解析。
  const retrySource = stripTypeScriptTypes(readFileSync(new URL("../../packages/runtime-sandbox/src/model-retry-policy.ts", import.meta.url), "utf8"));
  const retryUrl = `data:text/javascript;base64,${Buffer.from(retrySource).toString("base64")}`;
  const contextSource = stripTypeScriptTypes(readFileSync(new URL("../../packages/runtime-sandbox/src/pi-main-request-budget.ts", import.meta.url), "utf8"))
    .replace('"./private-credential-reader.js"', JSON.stringify(readerUrl))
    .replace('"./model-retry-policy.js"', JSON.stringify(retryUrl));
  const contextUrl = `data:text/javascript;base64,${Buffer.from(contextSource).toString("base64")}`;
  let source = readFileSync(new URL("../pi-observational-memory-governed.ts", import.meta.url), "utf8");
  source = source.replace('"/opt/deepsonar/pi-extensions/node_modules/pi-observational-memory/src/index.ts"', JSON.stringify(doubleUrl))
    .replace('"/opt/deepsonar/pi-extensions/node_modules/pi-observational-memory/src/runtime.js"', JSON.stringify(doubleUrl))
    .replace('"@earendil-works/pi-ai/compat"', JSON.stringify(doubleUrl))
    .replace('"/opt/deepsonar/request-budget-source/pi-main-request-budget.ts"', JSON.stringify(contextUrl))
    .replace('"/opt/deepsonar/dsh/deepsonar-private-reader.mjs"', JSON.stringify(runtimeReaderUrl));
  const code = stripTypeScriptTypes(source, { mode: "transform", sourceUrl: "governed-om-unit.ts" });
  const { createGovernedObservationalMemoryExtension } = await import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`);
  return { createGovernedObservationalMemoryExtension, config: structuredClone(FROZEN_CONFIG) };
}

// Feed an actual Gateway response (or an SDK's message-only carrier) through the
// production wrapper's worker, settle and compaction hooks; no classifier double.
// Optional integration adapters preserve the old two-argument unit API:
// controlRequest({method,path,headers}) and modelRequest({model,context,options})
// return {statusCode,body,headers?}; config/token/api select the actual frozen Job.
// The wrapper itself still generates correlation IDs and performs HTTP controls.
export async function createFailureBoundary(errorMessage, receipt = { status: "unknown" }, options = {}) {
  const { createGovernedObservationalMemoryExtension: create, config: defaultConfig } = await loadGovernedBoundary();
  const config = options.config ?? defaultConfig;
  const token = options.token ?? "offline-unit";
  const bridgeErrors = [];
  const root = mkdtempSync(path.join(tmpdir(), "om-gateway-boundary-"));
  const credentialDirectory = path.join(root, `.deepsonar-credentials-${randomUUID()}`);
  mkdirSync(credentialDirectory, { mode: 0o700 });
  const gatewayTokenFile = path.join(credentialDirectory, "gateway-token");
  const controlTokenFile = path.join(credentialDirectory, "control-token");
  writeFileSync(gatewayTokenFile, "offline-main", { flag: "wx", mode: 0o600 });
  writeFileSync(controlTokenFile, "offline-control", { flag: "wx", mode: 0o600 });
  const previous = Object.fromEntries(["TEMP", "TMPDIR", "PI_CODING_AGENT_DIR", "PI_OBSERVATIONAL_MEMORY_PASSIVE",
    "DEEPSONAR_GATEWAY_TOKEN_FILE", "DEEPSONAR_CONTROL_TOKEN_FILE"]
    .map((key) => [key, process.env[key]]));
  process.env.DEEPSONAR_GATEWAY_TOKEN_FILE = gatewayTokenFile;
  process.env.DEEPSONAR_CONTROL_TOKEN_FILE = controlTokenFile;
  process.env.TEMP = root;
  process.env.TMPDIR = root;
  process.env.PI_CODING_AGENT_DIR = root;
  process.env.PI_OBSERVATIONAL_MEMORY_PASSIVE = "1";
  const receiptServer = createServer(async (req, res) => {
    if (options.controlRequest) {
      try {
        const response = await options.controlRequest({ method: req.method, path: req.url, headers: req.headers });
        res.writeHead(response.statusCode, response.headers ?? { "content-type": "application/json" });
        res.end(typeof response.body === "string" ? response.body : JSON.stringify(response.body));
      } catch (error) {
        bridgeErrors.push(error); res.writeHead(500); res.end();
      }
      return;
    }
    if (req.headers.authorization === `Bearer ${token}` && req.url === "/om/_allowance") {
      res.writeHead(200, { "content-type": "application/json" }); res.end('{"remaining_tokens":null}'); return;
    }
    if (req.headers.authorization !== `Bearer ${token}` || !/^\/om\/_settlement\/[a-f0-9-]{36}$/u.test(req.url)) {
      res.writeHead(403); res.end(); return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(receipt));
  });
  await new Promise((resolve) => receiptServer.listen(0, "127.0.0.1", resolve));
  const close = () => {
    receiptServer.closeAllConnections(); receiptServer.close();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  };
  const hooks = new Map();
  const messages = [];
  const entries = [];
  const model = { provider: config.model.provider, id: config.model.id, api: options.api ?? "openai-completions", baseUrl: `http://127.0.0.1:${receiptServer.address().port}/om` };
  const context = { cwd: root, mode: "rpc", hasUI: true,
    ui: { notify: () => { throw new Error("RPC must not create UI frames"); } },
    model: { provider: "main", id: "main", contextWindow: 1000000 },
    sessionManager: { getSessionId: () => "gateway-boundary", getSessionFile: () => path.join(root, "session.jsonl") },
    modelRegistry: { find: () => model, getApiKeyAndHeaders: async () => ({ ok: true, apiKey: token }),
      async *streamSimple(model, context, streamOptions) {
        if (options.modelRequest) {
          const response = await options.modelRequest({ model, context, options: streamOptions });
          if (response.statusCode >= 400) yield { type: "error", error: {
            errorMessage: `${response.statusCode} ${typeof response.body === "string" ? response.body : JSON.stringify(response.body)}`,
          } };
          else yield { type: "done", message: { provider: model.provider, model: model.id } };
          return;
        }
        yield { type: "error", error: { errorMessage } };
      } },
  };
  const pi = { on: (name, handler) => hooks.set(name, [...(hooks.get(name) ?? []), handler]),
    registerTool() {}, registerCommand() {},
    sendMessage: (message) => messages.push(message), appendEntry: (...args) => entries.push(args),
  };
  try { create(config)(pi); } catch (error) { close(); throw error; }
  return { messages, entries, bridgeErrors, close,
    async event(name) { let result; for (const handler of hooks.get(name) ?? []) result = await handler({}, context); return result; },
  };
}
