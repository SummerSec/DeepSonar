import type { FastifyInstance } from "fastify";

export interface PlatformUpgradeState {
  phase: string;
  generation: string;
  runtime_role: string;
  target_version: string;
  current_role: string;
}
export interface PlatformMaintenanceIdentity { generation: string; version: string }
export function maintenanceIdentityMatches(state: PlatformUpgradeState | null, identity: PlatformMaintenanceIdentity): boolean {
  if (!state) return false;
  if (!identity.generation) return state.phase === "active" && state.generation === "" && state.runtime_role === "";
  return state.generation === identity.generation && state.runtime_role === state.current_role
    && state.target_version === identity.version && ["preparing", "active"].includes(state.phase);
}

/** Stops are registered before starting the next service, so partial startup
 * failures and every closed transition stop all services already started.
 * Stopping a timer is not cancellation of an external operation already sent;
 * the host must drain and fence DB roles before taking/restoring a snapshot.
 */
export function createPlatformMaintenanceGate(deps: {
  readState: () => Promise<PlatformUpgradeState | null>;
  identity: PlatformMaintenanceIdentity;
  start: (registerStop: (stop: () => void) => void) => void;
  onClose?: () => void;
}) {
  let state: PlatformUpgradeState | null = null;
  let matched = false;
  let bootReady = false;
  let consoleBootstrapped = false;
  let bootPhase: string | undefined;
  const warming = () => consoleBootstrapped && !closed && matched && state?.phase === "active" && !bootReady;
  let active = false;
  let closed = false;
  let refreshPending: Promise<void> | null = null;
  let stops: Array<() => void> = [];
  const closeHandlers: Array<() => void> = [];
  const stop = () => {
    active = false;
    const current = stops; stops = [];
    for (const close of current.reverse()) { try { close(); } catch { /* Keep closing remaining services. */ } }
    deps.onClose?.();
    for (const close of closeHandlers) { try { close(); } catch { /* Close other connections too. */ } }
  };
  const refresh = (): Promise<void> => {
    if (closed) return Promise.resolve();
    if (refreshPending) return refreshPending;
    refreshPending = (async () => {
      try { state = await deps.readState(); matched = maintenanceIdentityMatches(state, deps.identity); }
      catch { state = null; matched = false; }
      if (matched) bootPhase ??= state?.phase;
      if (closed || !matched || !bootReady || state?.phase !== "active") { stop(); return; }
      if (active) return;
      try {
        deps.start((close) => stops.push(close));
        active = true;
      } catch { stop(); matched = false; }
    })().finally(() => { refreshPending = null; });
    return refreshPending;
  };
  return {
    refresh,
    onClose: (close: () => void) => { closeHandlers.push(close); },
    // Only a process booted against an already active database can enter this mode.
    enableWarmupConsole: () => { consoleBootstrapped = bootPhase === "active"; },
    warming,
    setBootReady: () => { bootReady = true; },
    active: () => active,
    identityMatches: () => matched,
    status: () => ({
      maintenance: !active,
      maintenance_ready: matched && bootReady,
      upgrade_phase: state?.phase ?? "unavailable",
      upgrade_generation: state?.generation ?? "",
      upgrade_runtime_role: state?.runtime_role ?? "",
      upgrade_target_version: state?.target_version ?? "",
    }),
    close: () => { closed = true; matched = false; stop(); },
  };
}
export type PlatformMaintenanceGate = ReturnType<typeof createPlatformMaintenanceGate>;

// Match registered routes, never raw path prefixes. Normal auth and project
// checks still run. Some GETs perform operations, so reads are opt-in too.
const historyReads = new Set([
  "/health", "/health/startup", "/auth/status", "/auth/me", "/platform/claims", "/platform/updates",
  "/dashboard/overview", "/dashboard/ops", "/dashboard/usage", "/dashboard/summary-audit", "/projects", "/projects/:id",
  "/projects/:id/canvases", "/projects/:id/findings/summary", "/projects/:id/reports",
  "/projects/:id/roles", "/projects/:id/settings", "/projects/:id/shared-assets", "/projects/:id/workspace-snapshots",
  "/projects/:id/coverage",
  "/projects/:id/goal-autopilot", "/projects/:id/delivery-summary", "/tasks/:canvasId/retry-availability",
  "/canvases/:id", "/canvases/:id/messages/:messageId/attachments/:versionId/content",
  "/canvases/:id/messages/:messageId/attachments/:versionId/preview",
  ...["summary", "delta", "nodes/:nodeId", "messages", "broadcasts", "convergence", "report",
    "reports", "report/availability", "facts", "facts/:nodeId", "facts/summary", "coverage",
    "finding-relations", "finding-research", "quality", "surface-traffic", "traffic", "traffic/facets",
  ].map(path => `/canvases/:id/${path}`),
  "/jobs", "/jobs/:id", "/jobs/waiting-classification",
  ...["events", "evidence", "evidence/runtime", "evidence/session", "evidence/session/download",
    "evidence/stream", "gateway-upstream-errors", "recovery-diagnostics"].map(path => `/jobs/:id/${path}`),
  "/findings", "/findings/:id",
  ...["report", "reports", "evidence-trace", "relations", "shared-assets", "duplicates",
    "program-eligibility", "program-eligibility/reviews"].map(path => `/findings/:id/${path}`),
  "/reports/:id/markdown", "/reports/:id/sarif", "/reports/:id/openui", "/reports/:id/html", "/reports/:id/citations",
  "/reports/:id/citations/:versionId/content", "/reports/:id/citations/:versionId/preview",
]);
const sessionWrites = new Set(["/auth/login", "/auth/logout", "/auth/change-password"]);

/** Install before auth and WebSocket route registration: even GET and upgrade
 * requests must not reach business handlers during maintenance. Health bypasses
 * the usual runtime probe handler while closed and performs no upstream I/O.
 */
export function registerPlatformMaintenanceGuard(app: FastifyInstance, gate: PlatformMaintenanceGate, version: string): void {
  gate.onClose(() => {
    for (const socket of app.websocketServer?.clients ?? []) socket.terminate();
  });
  app.addHook("onRequest", async (request, reply) => {
    await gate.refresh();
    if (gate.active()) return;
    if (gate.warming() && !request.headers.upgrade) {
      const route = request.routeOptions.url ?? "";
      if (request.method === "GET" && historyReads.has(route)) return;
      if (request.method === "POST" && sessionWrites.has(route)) return;
      return reply.code(503).send({ error: "运行环境准备中，暂时只能查看历史任务", error_code: "RUNTIME_WARMING_UP" });
    }
    if (request.method === "GET" && request.url.split("?")[0] === "/health" && !request.headers.upgrade) {
      return reply.send({ ok: true, ready: false, version, ...gate.status() });
    }
    return reply.code(503).send({ error: "platform maintenance", error_code: "PLATFORM_MAINTENANCE" });
  });
}
