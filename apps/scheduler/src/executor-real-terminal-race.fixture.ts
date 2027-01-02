import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mock } from "node:test";
import type { PlatformRuntimeHandlerContext } from "./domains/platform-api/registry.js";
import type { EventEnvelopeInput } from "@deepsonar/shared-types";
import type { RealAgentResult } from "@deepsonar/runtime-sandbox";
import { isActiveInflightPendingEffect } from "./domains/job-attempt/active-inflight-effect.js";

// Only transport/storage boundaries are replaced. executeReal and the registry
// retain their production semantic state, validation and terminal selection.
const runtime = await import("@deepsonar/runtime-sandbox");
const productionRunRealAgent = runtime.runRealAgent;
const database = await import("./db.js");
const { DEFAULT_FINDING_PROTOCOL } = await import("./finding-protocol.js");
const { config } = await import("./config.js");
export const jobId = randomUUID();
export const attemptId = randomUUID();
export const projectId = randomUUID();
const canvasId = randomUUID();
export const rootId = randomUUID();
const operations = ["mark_job_done", "request_human", "submit_plan", "submit_hub_decision", "publish_shared_asset", "list_shared_assets", "ack_human_message"];
const snapshot = {
  name: "audit", role_kind: "role", agent_cli: "pi",
  model: undefined as string | undefined,
  credential_id: undefined as string | undefined,
  credential_provider: undefined as string | undefined,
  settings_config_json: undefined as Record<string, unknown> | undefined,
  model_budget: undefined as import("@deepsonar/shared-types").ModelTokenBudget | undefined,
  agent_runtime: runtime.freezeAgentCliRuntime(runtime.AGENT_CLI_RUNTIME_ADAPTERS.pi),
  platform_tools: operations, network_policy: { allow_egress: false },
  env_vars: {}, env_keys: [], config_files: [], skills: [], commands: [], mcps: [], subagents: [],
  instructions_markdown: "Offline terminal race verification.",
  shared_assets: [] as Array<Record<string, unknown>>,
  runtime_image: { image_key: "deepsonar-base", image_ref: "offline:fixture", image_digest: "sha256:offline" },
};
const job = { id: jobId, project_id: projectId, canvas_id: canvasId, sandbox_id: "offline-sandbox",
  payload_json: {}, agent_snapshot_json: snapshot };
let scenario: (runnerOptions: Parameters<typeof runtime.runRealAgent>[1]) => Promise<void | RealAgentResult>;
let preflight: (type: string) => Promise<void> = async () => {};
let events: EventEnvelopeInput[] = [];
let runnerCalls = 0;
let bundleCalls = 0;
let omitRunnerDispose = false;
let gate: (() => boolean) | undefined;
let recoveryGuard: Parameters<typeof runtime.runRealAgent>[1]["recoveryGuard"];
let runtimeBudget: Parameters<typeof runtime.runRealAgent>[1]["modelBudget"];
let diagnosticRows: Record<string, unknown>[] = [];
let publication: Parameters<typeof setSharedAssetPublication>[0] = {};
let publishedInputs: Array<Parameters<typeof import("./domains/shared-assets/index.js").createSharedAsset>[0]> = [];
let workspaceReads = 0;
let frozenResourceFiles: Record<string, Buffer> = {};
let runtimeControlSkills = "";
let completionDiagnosticStub: {
  receipt?: { event_id: string; payload_json: Record<string, unknown> } | null;
  recovery?: { job_seq: number; payload_json: Record<string, unknown> } | null;
  handoffResult?: boolean;
} = {};
let handoffCalls: Array<{ jobId: string; attemptId: string; errorMessage: string }> = [];
type FixtureEffectRow = {
  effect_kind: string;
  status: "effect_pending" | "unknown" | "settled";
  attempt_id?: string;
  settlement_status?: string | null;
  total_tokens?: number | null;
  repair_receipt_ref?: string | null;
};
let completionBlockerFixture: {
  effectCount?: number;
  effects?: FixtureEffectRow[];
  rejectedReceipt?: { event_id: string; payload_json: Record<string, unknown> } | null;
  recoveryRow?: Record<string, unknown> | null;
} = {};
const fakeSql = Object.assign(async (strings: TemplateStringsArray, ...values: unknown[]) => {
  const query = strings.join("?").replace(/\s+/g, " ").trim();
  if (query === "SELECT * FROM job_continuations WHERE target_job_id=?") {
    assert.deepEqual(values, [jobId]);
    return [];
  }
  if (query.includes("FROM human_requests")) return []; // This fixture has no durable continuation checkpoint.
  if (query.startsWith("SELECT * FROM jobs")) return [job];
  if (query.startsWith("SELECT * FROM credentials WHERE id =")) {
    return [{ id: snapshot.credential_id, status: "active", provider: snapshot.credential_provider ?? "openai" }];
  }
  if (query.includes("SELECT id,project_id,status,lease_expires_at")) {
    return [{ id: jobId, project_id: projectId, status: "running", leased: true, within_time: true }];
  }
  if (query.startsWith("SELECT id,status,cancel_requested FROM job_attempts")) {
    return [{ id: attemptId, status: "active", cancel_requested: false }];
  }
  if (query.includes("COALESCE(budget_owner_job_id,id) AS root")) return [{ root: jobId }];
  if (query.includes("SELECT id FROM jobs WHERE id=")) return [{ id: jobId }];
  if (query.includes("FROM job_continuations")) return [];
  if (query.includes("AS revision")) {
    return [{
      count: completionBlockerFixture.rejectedReceipt ? 1 : 0,
      revision: completionBlockerFixture.rejectedReceipt ? 0 : null,
    }];
  }
  if (query.includes("payload_json->>'status'='rejected'")) {
    return completionBlockerFixture.rejectedReceipt ? [completionBlockerFixture.rejectedReceipt] : [];
  }
  if (query.includes("FROM job_attempt_effects e JOIN jobs j")) {
    const receiptRef = completionBlockerFixture.rejectedReceipt?.event_id;
    return (completionBlockerFixture.effects ?? [])
      .filter((row) => row.effect_kind === "gateway_model_request" && receiptRef && row.repair_receipt_ref === receiptRef)
      .map((row) => ({
        status: row.status,
        settlement_status: row.settlement_status ?? null,
        total_tokens: row.total_tokens ?? null,
      }));
  }
  if (query.includes("payload_json->>'subtype'=") && query.includes("payload_json->>'kind'='state'")) {
    const row = completionBlockerFixture.recoveryRow ?? completionDiagnosticStub.recovery;
    return row ? [row] : [];
  }
  if (query.includes("payload_json->>'subtype'=") && query.includes("payload_json->>'kind'='wake'")) {
    return [{ count: 0 }];
  }
  if (query.includes("payload_json->>'subtype'='repair_generation'")) {
    return [];
  }
  if (query.includes("SELECT COUNT(*)::int AS count FROM job_attempt_effects")) {
    if (completionBlockerFixture.effects) {
      const blockingCount = completionBlockerFixture.effects.filter((row) =>
        row.status === "unknown"
        || (row.status === "effect_pending" && !isActiveInflightPendingEffect({
          jobStatus: "running",
          attemptStatus: "active",
          attemptCancelRequested: false,
          effectStatus: row.status,
          effectKind: row.effect_kind,
          effectAttemptId: row.attempt_id ?? attemptId,
          attemptId,
        })),
      ).length;
      return [{ count: blockingCount }];
    }
    return [{ count: completionBlockerFixture.effectCount ?? 0 }];
  }
  if (query.includes("COALESCE(e.status='unknown'")) return [];
  if (query.includes("e.effect_kind IN ('agent_run','agent_resume','gateway_model_request')")) return [];
  if (query === "SELECT c.target_json FROM jobs j JOIN canvases c ON c.id = j.canvas_id AND c.project_id = j.project_id WHERE j.id = ? AND j.canvas_id = ? AND c.id = ?") {
    assert.deepEqual(values, [jobId, canvasId, canvasId]);
    return [{ target_json: { effective_finding_protocol: DEFAULT_FINDING_PROTOCOL } }];
  }
  if (query.startsWith("SELECT id, attempt_no, snapshot_identity_json FROM job_attempts")) return [{ id: attemptId, attempt_no: 1 }];
  if (query.startsWith("UPDATE jobs SET payload_json") || query.startsWith("UPDATE jobs SET transcript_uri")) return [];
  if (query.startsWith("SELECT j.id FROM jobs j JOIN job_attempts")) { assert.deepEqual(values, [jobId, attemptId]); return [{ id: jobId }]; }
  if (query.includes("AS artifacts")) return [{ artifacts: "0", findings: "0", facts: "0", unattributed_job_artifacts: "0" }];
  if (query.startsWith("SELECT event_id,payload_json,created_at FROM events")
    || query.startsWith("SELECT event_id,payload_json FROM events")) {
    return completionDiagnosticStub.receipt ? [completionDiagnosticStub.receipt] : [];
  }
  if (query.startsWith("SELECT payload_json,job_seq FROM events")) {
    const row = completionBlockerFixture.recoveryRow ?? completionDiagnosticStub.recovery;
    return row ? [row] : [];
  }
  if (query.startsWith("SELECT 1 FROM events") || query.startsWith("SELECT payload_json FROM events")
    || query.startsWith("SELECT event_id,type FROM events")) return [];
  if (query.startsWith("SELECT a.id FROM job_attempts a JOIN jobs j")) {
    assert.deepEqual(values, [attemptId, jobId, "offline-sandbox"]);
    assert.match(query, /a\.status='active' AND a\.cancel_requested=false/);
    assert.match(query, /j\.status='running' AND j\.lease_expires_at > now\(\)/);
    return publication.attemptCurrent === false ? [] : [{ id: attemptId }];
  }
  if (query.includes("FROM human_requests")) return []; // This fixture has no durable continuation checkpoint.
  if (query.includes("FROM shared_asset_project_policies")) {
    return [{ platform_enabled: true }];
  }
  if (query.includes("FROM shared_asset_versions v")) {
    return snapshot.shared_assets.map((item) => ({ version_id: item.version_id }));
  }
  if (query.includes("FROM job_attempt_effects") && query.includes("shared_asset_deliver")) {
    return snapshot.shared_assets
      .filter((item) => typeof item.mount_path === "string" && Boolean(frozenResourceFiles[item.mount_path]))
      .map((item) => ({
        version_id: item.version_id,
        status: "settled",
        outcome: "delivered",
        read_path: item.mount_path,
      }));
  }
  throw new Error(`Unexpected executor database access: ${query}`);
}, {
  json: (value: unknown) => value,
  begin: async (callback: (tx: unknown) => Promise<unknown>) => callback(fakeSql),
});
mock.module(new URL("./db.js", import.meta.url), { namedExports: { ...database, sql: fakeSql } });
const runtimeModule = await import("./runtime.js");
const host = {
  readWorkspaceFile: async (filePath: string) => {
    const bytes = frozenResourceFiles[filePath];
    if (!bytes) throw new Error("RESOURCE_READ_UNAVAILABLE");
    return bytes;
  },
};
mock.module(new URL("./runtime.js", import.meta.url), { namedExports: { ...runtimeModule,
  runner: { ensureHost: async () => host },
} });
const core = await import("./core.js");
let ingestion: Pick<typeof core, "preflightDeferredSemanticEvent" | "ingestEvent" | "ingestEventBundle"> | undefined;
export function usePostgresIngestion(application: NonNullable<typeof ingestion>) {
  ingestion = application;
  operations.push("graph_query", "emit_fact");
}
mock.module(new URL("./core.js", import.meta.url), { namedExports: { ...core,
  rolesForProject: async () => [{ name: "audit", title: "Audit", description: "Offline role" }],
  rulesForProject: async () => ({ minVerifySeverity: "low", maxIntentsPerDecision: 8 }),
  assertJobCanPublishSharedAsset: async (actualJob: string, sandboxId: string | null) => {
    assert.equal(actualJob, jobId); assert.equal(sandboxId, "offline-sandbox");
    if (publication.current === false) throw new Error("shared_asset_publish_job_not_running");
  },
  preflightDeferredSemanticEvent: async (id: string, type: "human" | "hub_decision", payload: unknown) => {
    if (ingestion) return ingestion.preflightDeferredSemanticEvent(id, type, payload);
    assert.ok(type === "human" || type === "hub_decision");
    await preflight(type);
  },
  ingestEvent: async (id: string, event: EventEnvelopeInput) => {
    if (ingestion) return ingestion.ingestEvent(id, event);
    events.push(event);
  },
  ingestEventBundle: async (id: string, bundle: EventEnvelopeInput[]) => {
    bundleCalls++; events.push(...bundle);
    if (ingestion) return ingestion.ingestEventBundle(id, bundle);
  },
} });
const sharedAssets = await import("./domains/shared-assets/index.js");
mock.module(new URL("./domains/shared-assets/index.js", import.meta.url), { namedExports: { ...sharedAssets,
  createSharedAsset: async (input: Parameters<typeof sharedAssets.createSharedAsset>[0]) => {
    assert.equal(input.origin, "agent");
    assert.equal(input.jobId, jobId);
    assert.equal(input.attemptId, attemptId);
    assert.equal(input.sandboxId, "offline-sandbox");
    publishedInputs.push(input);
    await publication.beforePublish?.();
    if (publication.error) throw publication.error;
    return publication.result ?? { id: "00000000-0000-4000-8000-000000000201",
      version_id: "00000000-0000-4000-8000-000000000202", content_sha256: "a".repeat(64), current_version: 2,
      created_by: "private actor metadata" };
  },
} });
const tokens = await import("./domains/platform-api/tokens.js");
mock.module(new URL("./domains/platform-api/tokens.js", import.meta.url), { namedExports: { ...tokens,
  authenticateJobCapabilityToken: async (actualJob: string, token: string) => {
    assert.equal(actualJob, jobId); assert.equal(token, "offline-capability");
    return { jobId, projectId, canvasId, tokenId: "offline-token", operationIds: operations };
  },
} });
const gateway = await import("./gateway.js");
mock.module(new URL("./gateway.js", import.meta.url), { namedExports: { ...gateway,
  mintJobToken: async () => ({ id: "offline-gateway-token-id", plaintext: "offline-gateway-token" }),
} });
const graph = await import("./graph.js");
mock.module(new URL("./graph.js", import.meta.url), { namedExports: { ...graph,
  buildGraphSnapshot: async () => ({ scope: "agent", yaml: "root: offline", yamlChars: 13,
    truncated: false, omitted: {}, nodeCounts: {}, projectedReferableIds: [rootId] }),
} });
const images = await import("./runtime-images.js");
mock.module(new URL("./runtime-images.js", import.meta.url), { namedExports: { ...images,
  listHubRuntimeImageCatalog: async () => [],
} });
const graphQuery = await import("./graph-query.js");
mock.module(new URL("./graph-query.js", import.meta.url), { namedExports: { ...graphQuery,
  seedGraphQueryProjectedIds: async () => [],
} });
const context = await import("./domains/context/index.js");
mock.module(new URL("./domains/context/index.js", import.meta.url), { namedExports: { ...context,
  persistJobRuntimeContext: async () => {},
} });
const humanMessages = await import("./domains/canvas/human-messages.js");
let ackHumanMessageHandler: typeof humanMessages.acknowledgeHumanMessage = humanMessages.acknowledgeHumanMessage;
export function setAckHumanMessage(handler?: typeof humanMessages.acknowledgeHumanMessage) {
  ackHumanMessageHandler = handler ?? humanMessages.acknowledgeHumanMessage;
}
mock.module(new URL("./domains/canvas/human-messages.js", import.meta.url), { namedExports: { ...humanMessages,
  registerHumanMessageRuntime: async () => async () => {},
  acknowledgeHumanMessage: (...args: Parameters<typeof humanMessages.acknowledgeHumanMessage>) => ackHumanMessageHandler(...args),
} });
const canvasUpdates = await import("./canvas-updates.js");
mock.module(new URL("./canvas-updates.js", import.meta.url), { namedExports: { ...canvasUpdates,
  subscribeCanvasUpdates: async () => async () => {},
} });
const evidence = await import("./evidence.js");
mock.module(new URL("./evidence.js", import.meta.url), { namedExports: { ...evidence,
  JobEvidenceWriter: class {
    attemptId = attemptId;
    setSession() {}
    async appendNormalized(event: Record<string, unknown>) { diagnosticRows.push(event); return diagnosticRows.length; }
    async appendNormalizedPersisted(event: Record<string, unknown>) { diagnosticRows.push(event); return { seq: diagnosticRows.length, event }; }
    async finalize() { return { uri: "offline:transcript" }; }
  },
} });
mock.module("@deepsonar/runtime-sandbox", { namedExports: { ...runtime,
  runRealAgent: async (actualHost: unknown, options: Parameters<typeof runtime.runRealAgent>[1]) => {
    assert.equal(actualHost, host);
    runtimeControlSkills = JSON.stringify(options.skills);
    runnerCalls++;
    gate = options.completionGate;
    recoveryGuard = options.recoveryGuard; runtimeBudget = options.modelBudget;
    const dispose = await options.onRunReady!({
      sendMessage: async () => {}, writeWorkspaceFile: async () => {},
      readWorkspaceFile: async (path: string, maxBytes: number) => {
        workspaceReads++;
        assert.equal(path, "/workspace/trial.txt"); assert.equal(maxBytes, config.sharedAssets.maxFileBytes);
        if (publication.readError) throw publication.readError;
        const bytes = Buffer.from(publication.source ?? "trial evidence");
        await publication.afterRead?.();
        return bytes;
      },
    } as Parameters<NonNullable<typeof options.onRunReady>>[0]);
    try { return await scenario(options) ?? { text: "", files: {} }; } finally {
      if (omitRunnerDispose) assert.ok(listRuntimeHandlers(jobId).length > 0, "handler remains live before executor fallback cleanup");
      else if (typeof dispose === "function") await dispose();
      else await dispose?.dispose();
    }
  },
} });
const completionRecoveryHandoff = await import("./domains/job-attempt/completion-recovery-handoff.js");
mock.module(new URL("./domains/job-attempt/completion-recovery-handoff.js", import.meta.url), { namedExports: { ...completionRecoveryHandoff,
  handoffJobToCompletionRecoveryWait: async (_db: unknown, input: { jobId: string; attemptId: string; errorMessage: string }) => {
    handoffCalls.push(input);
    return completionDiagnosticStub.handoffResult === false
      ? { handedOff: false as const }
      : { handedOff: true as const, state: {} as never };
  },
} });
const { executeReal } = await import("./executor-real.js");
const { invokeRuntimeHandler, listRuntimeHandlers } = await import("./domains/platform-api/registry.js");

export function completionReady() { return gate?.(); }
export async function piRecoveryAllowed() { assert.ok(recoveryGuard); return recoveryGuard(); }
export function frozenRuntimeBudget(): import("@deepsonar/shared-types").ModelTokenBudget | undefined { return runtimeBudget; }
export function setPreflight(callback: (type: string) => Promise<void>) { preflight = callback; }
export function call(operationId: string, input: unknown, options: Partial<PlatformRuntimeHandlerContext> = {}) {
  return invokeRuntimeHandler({ jobId, projectId, canvasId, operationId, input,
    eventId: randomUUID(), tokenId: "offline-token", idempotencyKey: null,
    completionAttemptId: attemptId, ...options });
}
export function terminalEvents() { return events.filter(event => ["human", "done", "hub_decision"].includes(event.type)); }
export function terminalBundleCalls() { return bundleCalls; }
export function completionDiagnosticEvidence() { return diagnosticRows.filter(row => row.type === "run.completion_diagnostic"); }
export function runtimeDiagnosticEvidence() { return diagnosticRows.filter(row => row.type === "runtime.diagnostic"); }
export function setCompletionRecoveryDiagnosticFixture(next: typeof completionDiagnosticStub) { completionDiagnosticStub = next; }
export function completionRecoveryHandoffCalls() { return handoffCalls; }
export function fixtureSnapshot() { return snapshot; }
export function fixtureProjectId() { return projectId; }
export function fixtureCanvasId() { return canvasId; }
export const runProductionRealAgent = productionRunRealAgent;
export function setSharedAssetPublication(options: { source?: string; error?: Error; readError?: Error;
  result?: Record<string, unknown>; current?: boolean; attemptCurrent?: boolean;
  beforePublish?: () => Promise<void>; afterRead?: () => Promise<void> }) {
  publication = options;
}
export function sharedAssetPublicationState() { return { inputs: publishedInputs, reads: workspaceReads }; }
export function readFrozenResource(filePath: string) { return host.readWorkspaceFile(filePath); }
export function agentControlSkills() { return runtimeControlSkills; }
export async function sharedAssetControlApp() {
  const { default: Fastify } = await import("fastify");
  const { registerPlatformControlRoutes, clearPlatformApiIdempotencyCache } = await import("./domains/platform-api/routes.js");
  clearPlatformApiIdempotencyCache();
  const app = Fastify(); registerPlatformControlRoutes(app);
  return { app, clearCache: clearPlatformApiIdempotencyCache };
}
export function setCompletionBlockerFixture(options: {
  effectCount?: number;
  effects?: FixtureEffectRow[];
  rejectedReceipt?: { event_id: string; payload_json: Record<string, unknown> } | null;
  recoveryRow?: Record<string, unknown> | null;
}) {
  completionBlockerFixture = options;
}
export async function runExecutor(act: (runnerOptions: Parameters<typeof runtime.runRealAgent>[1]) => Promise<void | RealAgentResult>, roleKind = "role", skipRunnerDispose = false,
  agentCli: "pi" | "dsh" = "pi", modelBudget?: import("@deepsonar/shared-types").ModelTokenBudget,
  resources: { assets: Array<Record<string, unknown>>; files: Record<string, Buffer> } = { assets: [], files: {} }) {
  omitRunnerDispose = skipRunnerDispose;
  snapshot.role_kind = roleKind;
  snapshot.agent_cli = agentCli; snapshot.agent_runtime = runtime.freezeAgentCliRuntime(runtime.AGENT_CLI_RUNTIME_ADAPTERS[agentCli]);
  snapshot.model = agentCli === "dsh" ? "smoke" : undefined;
  snapshot.credential_id = agentCli === "dsh" ? "00000000-0000-4000-8000-000000000999" : undefined;
  snapshot.credential_provider = agentCli === "dsh" ? "openai" : undefined;
  snapshot.settings_config_json = agentCli === "dsh"
    ? runtime.defaultDshPiAiSettings({ route: "openai", protocol: "openai-completions", baseURL: "http://127.0.0.1:1", model: "smoke" })
    : undefined;
  snapshot.model_budget = modelBudget; recoveryGuard = undefined; runtimeBudget = undefined;
  snapshot.shared_assets = resources.assets; frozenResourceFiles = resources.files; runtimeControlSkills = "";
  completionBlockerFixture = {};
  publication = {}; publishedInputs = []; workspaceReads = 0; handoffCalls = [];
  events = []; diagnosticRows = []; runnerCalls = 0; bundleCalls = 0; preflight = async () => {}; gate = undefined; scenario = act;
  const token = "offline-capability";
  try { await executeReal(jobId, ingestion ? "hub_reason" : "audit", { jobId, token, operationIds: operations, env: {
    DEEPSONAR_JOB_ID: jobId, DEEPSONAR_API_TOKEN: token,
    DEEPSONAR_API_BASE_URL: `${config.platformApi.sandboxUrl.replace(/\/$/, "")}/jobs/${jobId}`,
  } } as Parameters<typeof executeReal>[2]);
  } finally {
    assert.equal(runnerCalls, 1);
    assert.equal(listRuntimeHandlers(jobId).length, 0, "executor unregisters its live handler even when the runner throws");
  }
  return events.filter(event => event.type === "human" || event.type === "done" || event.type === "hub_decision");
}
