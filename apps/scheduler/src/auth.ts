import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import { audit } from "./audit.js";
import { config } from "./config.js";
import { sql } from "./db.js";
import { inc } from "./metrics.js";
import { PROJECT_MISMATCH } from "./project-scope.js";
import { resolveSessionToken } from "./users.js";
import { warnSwallowedError } from "./safe-error-log.js";

/**
 * 平台 API Token 鉴权（§6.1/SEC-01）
 * - Token 格式：deepsonar_<env>_<prefix>_<secret>；库中只存 sha256 哈希 + 前缀，明文仅创建/轮换时返回一次
 * - DEEPSONAR_AUTH_REQUIRED=true 时除豁免路由外全部要求 Bearer；DEEPSONAR_ADMIN_TOKEN 为引导管理员（不落库）
 * - scope 按路由表判定；admin 隐式拥有全部 scope；token 可限定单项目
 * - Provider Credential（LLM/Git 密钥）与 API Token 是两套东西，此处只管平台访问
 */

export const ALL_SCOPES = [
  "projects:read",
  "projects:write",
  "tasks:read",
  "tasks:write",
  "jobs:control",
  "findings:read",
  "findings:write",
  "assets:read",
  "assets:write",
  "assets:manage",
  "skills:read",
  "skills:write",
  "agents:read",
  "agents:write",
  "images:read",
  "images:manage",
  "images:approve",
  "tokens:manage",
  "exports:read",
  "exports:write",
  "imports:read",
  "imports:write",
  "admin",
] as const;

export interface Actor {
  type: "bootstrap_admin" | "api_token" | "user" | "internal";
  id: string | null;
  name: string;
  projectId: string | null;
  scopes: string[];
  /** 用户角色（仅 type=user） */
  role?: "admin" | "operator" | "viewer";
}

declare module "fastify" {
  interface FastifyRequest {
    actor?: Actor;
    authenticatedSessionId?: string;
  }
}

const INTERNAL: Actor = { type: "internal", id: null, name: "internal", projectId: null, scopes: ["admin"] };

export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** 生成 deepsonar_<env>_<prefix8>_<secret32>；哈希落库，明文只在此刻可见 */
export function generateToken(): { plaintext: string; prefix: string; hash: string } {
  const prefix = randomBytes(4).toString("hex");
  const secret = randomBytes(24).toString("base64url");
  const plaintext = `deepsonar_${config.auth.tokenEnv}_${prefix}_${secret}`;
  return { plaintext, prefix, hash: hashToken(plaintext) };
}

/** 路由 → 所需 scope（§6.1 scope 表）；未列出的写操作默认 admin，读操作只需已认证 */
const ROUTE_SCOPES: Record<string, string> = {
  "GET /health/startup": "tasks:read",
  "GET /metrics": "admin",
  "GET /knowledge": "projects:read",
  "GET /canvases/:id/knowledge": "projects:read",
  "GET /projects/:id/knowledge": "projects:read",
  "GET /projects/:id/knowledge/closeout/:rootId": "projects:read",
  "GET /projects/:id/knowledge/backfill": "projects:read",
  "POST /projects/:id/knowledge/closeout/:rootId/evaluate": "projects:write",
  "POST /projects/:id/knowledge": "projects:write",
  "POST /projects/:id/knowledge/:itemId/versions": "projects:write",
  "POST /projects/:id/knowledge/:itemId/archive": "projects:write",
  "POST /projects/:id/knowledge/:itemId/restore": "projects:write",
  "GET /projects/:id/knowledge/:itemId/human-reviews": "projects:read",
  "PUT /projects/:id/knowledge/:itemId/human-review": "projects:write",
  "DELETE /projects/:id/knowledge/:itemId/human-review": "projects:write",
  "GET /projects/:id/knowledge/activity": "projects:read",
  "GET /projects/:id/skill-observability": "projects:read",
  "GET /skill-observability": "projects:read",
  "GET /projects/:id/knowledge/receipts": "projects:read",
  "GET /projects/:id/knowledge/receipts/:receiptId": "projects:read",
  "GET /projects/:id/knowledge/:itemId": "projects:read",
  "GET /projects/:id/knowledge/:itemId/versions/:versionId": "projects:read",
  "GET /projects/:id/knowledge/:itemId/versions/:versionId/feedback": "projects:read",
  "GET /projects/:id/knowledge/:itemId/versions": "projects:read",
  "GET /projects/:id/knowledge/:itemId/versions/:versionId/grants": "projects:read",
  "POST /projects/:id/knowledge/:itemId/versions/:versionId/grants": "projects:write",
  "POST /projects/:id/knowledge/grants/:grantId/revoke": "projects:write",
  "POST /projects/:id/knowledge/:itemId/versions/:versionId/revoke": "projects:write",
  "GET /dashboard/overview": "projects:read",
  // 设备准入与管理面（#505）：读走 tasks:read（设备服务于任务执行），写走 admin；
  // 项目隔离在 handler 内按 devices.project_id 判定（project_id 为空 = 平台共享池）。
  "GET /devices": "tasks:read",
  "GET /device-leases": "tasks:read",
  "GET /devices/:id/events": "tasks:read",
  "POST /devices": "admin",
  "PATCH /devices/:id": "admin",
  "DELETE /devices/:id": "admin",
  "POST /device-leases/:id/release": "admin",
  "GET /dashboard/ops": "projects:read",
  "GET /dashboard/usage": "projects:read",
  "GET /dashboard/summary-audit": "projects:read",
  "GET /dashboard/quality": "projects:read",
  "GET /dashboard/quality/replay": "projects:read",
  "GET /projects/:id/quality": "projects:read",
  "GET /projects/:id/quality/replay": "projects:read",
  "GET /canvases/:id/quality": "tasks:read",
  "GET /canvases/:id/quality/replay": "tasks:read",
  "GET /projects": "projects:read",
  "POST /projects": "projects:write",
  "GET /projects/:id": "projects:read",
  "PATCH /projects/:id": "projects:write",
  "POST /projects/:id/archive": "projects:write",
  "POST /projects/:id/tasks": "tasks:write",
  "POST /projects/:id/events": "tasks:write",
  "GET /projects/:id/canvases": "tasks:read",
  "GET /projects/:id/settings": "agents:read",
  "PATCH /projects/:id/settings": "agents:write",
  "GET /projects/:id/roles": "agents:read",
  "GET /canvases/:id": "tasks:read",
  "GET /canvases/:id/broadcasts": "tasks:read",
  "GET /canvases/:id/messages": "tasks:read",
  "GET /canvases/:id/messages/:messageId/attachments/:versionId/content": "tasks:read",
  "GET /canvases/:id/messages/:messageId/attachments/:versionId/preview": "tasks:read",
  "POST /canvases/:id/messages": "tasks:write",
  "POST /canvases/:id/human-nodes/:nodeId/ignore": "jobs:control",
  // 画布收敛控制与其它画布控制端点同权：读取走 tasks:read，控制走 jobs:control。
  // （此前未登记，非 GET 落到默认 admin，operator 会话在 Web UI 上会 403。）
  "GET /canvases/:id/convergence": "tasks:read",
  "POST /canvases/:id/convergence/pause": "jobs:control",
  "POST /canvases/:id/convergence/resume": "jobs:control",
  "POST /canvases/:id/convergence/stop-after-gate": "jobs:control",
  "POST /canvases/:id/convergence/drain-priority": "jobs:control",
  "POST /canvases/:id/convergence/run-hub-now": "jobs:control",
  "GET /canvases/:id/summary": "tasks:read",
  "GET /canvases/:id/delta": "tasks:read",
  "GET /canvases/:id/coverage": "tasks:read",
  "GET /projects/:id/coverage": "tasks:read",
  "GET /canvases/:id/nodes/:nodeId": "tasks:read",
  "GET /canvases/:id/facts": "tasks:read",
  "GET /canvases/:id/facts/summary": "tasks:read",
  "GET /canvases/:id/facts/:nodeId": "tasks:read",
  "GET /canvases/:id/finding-research": "findings:read",
  "POST /projects/:id/finding-research/recluster": "findings:write",
  "PATCH /canvases/:id/facts/:nodeId/verification": "jobs:control",
  "GET /canvases/:id/report": "tasks:read",  "GET /canvases/:id/report/availability": "tasks:read",
  "GET /canvases/:id/reports": "tasks:read",
  "GET /projects/:id/reports": "tasks:read",
  "GET /findings/:id/report": "findings:read",
  "GET /findings/:id/reports": "findings:read",
  "POST /findings/:id/report": "jobs:control",
  // Internal resolver marker: authHook maps it to tasks:read or findings:read
  // after resolving the report scope. It is not an assignable token scope.
  "GET /reports/:id/markdown": "report:read",
  "GET /reports/:id/openui": "report:read",
  "GET /reports/:id/html": "report:read",
  "GET /reports/:id/citations": "report:read",
  "GET /reports/:id/citations/:versionId/content": "report:read",
  "GET /reports/:id/citations/:versionId/preview": "report:read",
  "GET /reports/:id/sarif": "tasks:read",
  "POST /canvases/:id/report/retry": "jobs:control",
  "POST /canvases/:id/report/refresh": "jobs:control",
  "POST /tasks/:canvasId/pause": "jobs:control",
  "POST /tasks/:canvasId/start": "jobs:control",
  "POST /tasks/:canvasId/retry": "jobs:control",
  "GET /tasks/:canvasId/retry-availability": "jobs:control",
  "POST /tasks/:canvasId/resume-session": "jobs:control",
  "PATCH /tasks/:canvasId": "tasks:write",
  "POST /tasks/:canvasId/archive": "tasks:write",
  "POST /tasks/:canvasId/unarchive": "tasks:write",
  "DELETE /tasks/:canvasId": "tasks:write",
  "POST /jobs": "tasks:write",
  "GET /jobs": "tasks:read",
  "GET /jobs/:id": "tasks:read",
  "GET /jobs/:id/gateway-upstream-errors": "tasks:read",
  "GET /jobs/:id/events": "tasks:read",
  "GET /jobs/:id/evidence": "tasks:read",
  "GET /jobs/:id/evidence/runtime": "tasks:read",
  "GET /jobs/:id/evidence/session": "tasks:read",
  "GET /jobs/:id/evidence/session/download": "tasks:read",
  "GET /jobs/:id/evidence/stream": "tasks:read",
  "PATCH /jobs/:id/priority": "jobs:control",
  "POST /jobs/:id/cancel": "jobs:control",
  "POST /jobs/:id/effects/:effectId/settlement": "admin",
  "GET /jobs/:id/recovery-diagnostics": "admin",
  "GET /jobs/waiting-classification": "admin",
  "POST /canvases/:id/jobs/cancel-active": "jobs:control",
  "POST /jobs/:id/continuations": "jobs:control",
  "POST /jobs/:id/resume": "jobs:control",
  "POST /jobs/:id/rerun": "jobs:control",
  "POST /jobs/:id/rerun-current": "jobs:control",
  "GET /findings": "findings:read",
  "GET /findings/:id": "findings:read",
  "GET /findings/:id/candidates": "findings:read",
  "GET /findings/:id/lexical-search": "findings:read",
  "GET /projects/:id/finding-quality/assets": "admin",
  "GET /projects/:id/finding-quality/protocols/:protocolId": "admin",
  "GET /projects/:id/finding-quality/protocols/:protocolId/report": "admin",
  "POST /projects/:id/finding-quality/protocols": "admin",
  "POST /projects/:id/finding-quality/protocols/:protocolId/freeze": "admin",
  "POST /projects/:id/finding-quality/protocols/:protocolId/declarations": "admin",
  "POST /projects/:id/finding-quality/protocols/:protocolId/declarations/:declarationId/payload": "admin",
  "POST /projects/:id/finding-quality/protocols/:protocolId/reviews": "admin",
  "POST /projects/:id/finding-quality/protocols/:protocolId/revoke": "admin",
  "GET /findings/:id/relations": "findings:read",
  "GET /canvases/:id/finding-relations": "findings:read",
  "POST /findings/:id/identity-sources": "admin",
  "POST /findings/:id/identity-sources/:sourceId/revisions": "admin",
  "POST /findings/:id/identity-sources/:sourceId/revoke": "admin",
  "POST /findings/:id/identity-mappings": "admin",
  "POST /findings/:id/identity-mappings/remap": "admin",
  "POST /findings/:id/identity-mappings/revoke": "admin",
  "GET /findings/:id/evidence-trace": "findings:read",
  "GET /findings/:id/duplicates": "findings:read",
  "GET /findings/:id/program-eligibility": "findings:read",
  "GET /findings/:id/program-eligibility/reviews": "findings:read",
  "POST /findings/:id/program-eligibility/reviews": "findings:write",
  "GET /program-materials": "projects:read",
  "GET /program-materials/:id": "projects:read",
  "POST /program-materials": "projects:write",
  "POST /program-materials/:id/revoke": "projects:write",
  "GET /projects/:id/findings/summary": "findings:read",
  "POST /findings/:id/verification-metadata": "findings:write",
  "PATCH /findings/:id/verify-status": "findings:write",
  "POST /findings/:id/vulnology/override": "admin",
  "POST /findings/:id/verify": "jobs:control",
  "POST /findings/:id/evidence-jobs": "jobs:control",
  "PATCH /findings/:id/disposition": "findings:write",
  "POST /findings/:id/comments": "findings:write",
  "DELETE /findings/:id/comments/:commentId": "findings:write",
  "POST /findings/:id/links": "findings:write",
  "DELETE /findings/:id/links/:linkId": "findings:write",
  "GET /projects/:id/shared-assets": "assets:read",
  "POST /projects/:id/shared-assets": "assets:write",
  "GET /projects/:id/shared-assets/policy": "assets:read",
  "PATCH /projects/:id/shared-assets/policy": "assets:write",
  "POST /projects/:id/shared-assets/retention/sweep": "assets:write",
  "GET /findings/:id/shared-assets": "assets:read",
  "POST /findings/:id/shared-assets": "assets:write",
  "GET /platform/shared-assets": "assets:manage",
  "POST /platform/shared-assets": "assets:manage",
  "POST /shared-assets/:id/archive": "assets:write",
  "PATCH /shared-assets/:id/review-hold": "assets:write",
  "POST /shared-assets/:id/promote": "assets:write",
  "POST /shared-assets/:id/restore": "assets:write",
  "GET /shared-assets/:id": "assets:read",
  "GET /shared-assets/:id/content": "assets:read",
  "GET /shared-assets/:id/preview": "assets:read",
  "PATCH /shared-assets/:id": "assets:write",
  "PATCH /shared-assets/:id/classification": "assets:write",
  "POST /shared-assets/:id/versions": "assets:write",
  "DELETE /shared-assets/:id": "assets:write",
  "GET /projects/:id/workspace-snapshots": "assets:read",
  "GET /projects/:id/canvases/:canvasId/workspace-snapshots": "assets:read",
  "POST /projects/:id/canvases/:canvasId/workspace-snapshots": "assets:write",
  "GET /projects/:id/canvases/:canvasId/workspace-snapshots/:snapshotId": "assets:read",
  "GET /projects/:id/canvases/:canvasId/workspace-snapshots/:snapshotId/archive": "assets:read",
  "POST /projects/:id/canvases/:canvasId/workspace-snapshots/:snapshotId/revoke": "assets:write",
  "POST /projects/:id/canvases/:canvasId/workspace-snapshots/:snapshotId/archive": "assets:write",
  "GET /skill-sources": "skills:read",
  "GET /skill-sources/:id": "skills:read",
  "POST /skill-sources": "skills:write",
  "POST /skill-sources/official-skills/recover": "skills:write",
  "POST /skill-sources/:id/sync": "skills:write",
  "POST /skill-sources/:id/trust": "skills:write",
  "PATCH /skill-sources/:id/auto-update": "skills:write",
  "DELETE /skill-sources/:id": "skills:write",
  "GET /projects/:id/skill-sources": "skills:read",
  "PUT /projects/:id/skill-sources/:sourceId": "skills:write",
  "GET /agent-roles": "agents:read",
  "POST /agent-roles": "agents:write",
  "PATCH /agent-roles/:id": "agents:write",
  "DELETE /agent-roles/:id": "agents:write",
  "GET /role-configs/global": "agents:read",
  "GET /role-configs/bindable": "agents:read",
  "PATCH /role-configs/:id/agent-cli": "agents:write",
  "PATCH /role-configs/:id/runtime-image": "agents:write",
  "POST /role-configs/:id/acknowledge-builtin": "agents:write",
  "POST /role-configs/:id/reset-instructions": "agents:write",
  "PUT /role-configs/global/:roleId": "agents:write",
  "GET /projects/:id/role-configs": "agents:read",
  "PUT /projects/:id/role-configs/:roleId": "agents:write",
  "DELETE /projects/:id/role-configs/:roleId": "agents:write",
  "GET /runtime-images": "images:read",
  "GET /runtime-images/registry": "images:read",
  "GET /runtime-images/contract-selftest": "images:read",
  "PATCH /runtime-images/registry/channel": "images:manage",
  "POST /runtime-images/registry/sync": "images:manage",
  "POST /runtime-images/registry/apply": "images:manage",
  "POST /runtime-images/registry/pull": "images:manage",
  "POST /runtime-images/registry/reconcile": "images:manage",
  "GET /runtime-images/registry/pull-status": "images:read",
  "POST /runtime-images/:id/detect-local": "images:read",
  "POST /runtime-images/:id([0-9a-fA-F-]{36})/detect-local": "images:read",
  "POST /runtime-images/:id/adopt-local": "images:approve",
  "POST /runtime-images/:id([0-9a-fA-F-]{36})/adopt-local": "images:approve",
  "GET /runtime-images/:id": "images:read",
  "GET /runtime-images/:id([0-9a-fA-F-]{36})": "images:read",
  "POST /runtime-images/import": "images:manage",
  "POST /runtime-images/:id/official-digest": "images:approve",
  "POST /runtime-images/manual-digest": "images:approve",
  "POST /runtime-image-versions/:id/rescan": "images:manage",
  "POST /runtime-image-versions/:id/status": "images:approve",
  "GET /runtime-image-versions/:id/usage": "images:read",
  "GET /runtime-images/tools/observability": "images:read",
  "GET /runtime-images/tool-requests": "images:read",
  "POST /runtime-images/tool-requests": "images:manage",
  "POST /runtime-images/tool-requests/:id/support": "images:manage",
  "POST /runtime-images/tool-requests/:id([0-9a-fA-F-]{36})/support": "images:manage",
  "POST /runtime-images/tool-requests/:id/review": "images:approve",
  "POST /runtime-images/tool-requests/:id([0-9a-fA-F-]{36})/review": "images:approve",
  "PUT /projects/:id/runtime-images/:imageId": "images:manage",
  "PATCH /runtime-images/:id/visibility": "images:manage",
  "PATCH /runtime-images/:id([0-9a-fA-F-]{36})/visibility": "images:manage",
  "GET /global-settings": "agents:read",
  "PATCH /global-settings": "agents:write",
  // #740 平台级全局暂停领取：状态供 Web 全局横幅读取；暂停 / 恢复仅平台管理员。
  "GET /platform/claims": "tasks:read",
  "POST /platform/claims/pause": "admin",
  "POST /platform/claims/resume": "admin",
  // #740 P1 slice 2：平台版本发现只读；仅平台管理员，项目级 token 拒绝。
  "GET /platform/updates": "admin",
  "GET /readiness": "agents:read",
  "GET /projects/:id/readiness": "agents:read",
  "GET /tokens": "tokens:manage",
  "POST /tokens": "tokens:manage",
  "POST /tokens/:id/revoke": "tokens:manage",
  "POST /tokens/:id/rotate": "tokens:manage",
  // /auth/me / logout：任意已认证主体（user / api_token / bootstrap）
  "POST /auth/logout": "projects:read",
  "POST /auth/change-password": "projects:read",
  "POST /auth/change-username": "projects:read",
  "POST /auth/ws-ticket": "tasks:read",
  "GET /users": "admin",
  "POST /users": "admin",
  "PATCH /users/:id": "admin",
  "POST /users/:id/password": "admin",
  "GET /credentials": "agents:read",
  "GET /credentials/providers": "agents:read",
  "GET /credentials/:id": "agents:read",
  "GET /credentials/:id/impact": "agents:read",
  "GET /credentials/:id/models": "agents:read",
  "GET /credentials/:id/compatibility": "agents:read",
  "GET /audit-logs": "admin",
  "GET /projects/:id/traffic-audit-policy": "projects:read",
  "PATCH /projects/:id/traffic-audit-policy": "projects:write",
  "GET /canvases/:id/surface-traffic": "tasks:read",
  "GET /canvases/:id/traffic": "tasks:read",
  "GET /canvases/:id/traffic/facets": "tasks:read",
  "GET /projects/:id/traffic": "tasks:read",
  "GET /projects/:id/traffic/facets": "tasks:read",
  "GET /traffic-audit": "tasks:read",
  "GET /traffic-audit/facets": "tasks:read",
  "GET /traffic-audit/:id": "tasks:read",
  "GET /traffic-audit/:id/raw": "tasks:read",
  "GET /traffic-audit/:id/download": "tasks:read",
  "DELETE /traffic-audit/:id": "projects:write",
  "POST /traffic-audit/cleanup": "admin",
  "GET /projects/:id/goal-autopilot": "tasks:read",
  "PUT /projects/:id/goal-autopilot/goal": "tasks:write",
  "POST /projects/:id/goal-autopilot/rounds": "tasks:write",
  "PATCH /projects/:id/goal-autopilot/state": "tasks:write",
  "POST /projects/:id/goal-autopilot/messages": "tasks:write",
  "GET /projects/:id/delivery-summary": "tasks:read",
  "GET /delivery-summary": "tasks:read",
  "POST /credentials": "agents:write",
  "PATCH /credentials/:id": "agents:write",
  "POST /credentials/:id/rotate": "agents:write",
  "POST /credentials/:id/status": "agents:write",
  "POST /credentials/:id/test": "agents:write",
  "POST /credentials/:id/models": "agents:write",
  "POST /credentials/models/preview": "agents:write",
  "DELETE /credentials/:id": "agents:write",
  "GET /workers": "admin",
  "GET /workers/:id/probe-state": "admin",
  "POST /workers/:id/probe-state/clear": "admin",
  "DELETE /workers/:id": "admin",
  "GET /ws": "tasks:read",
  "GET /terminal-ws": "jobs:control",
  "POST /projects/:id/exports": "exports:write",
  "POST /projects/:id/exports/preview": "exports:write",
  "GET /projects/:id/exports": "exports:read",
  "POST /platform/exports": "exports:write",
  "GET /platform/exports": "exports:read",
  "GET /exports/:id": "exports:read",
  "GET /exports/:id/download": "exports:read",
  "POST /exports/:id/cancel": "exports:write",
  "DELETE /exports/:id": "exports:write",
  "POST /imports": "imports:write",
  "GET /imports/:id": "imports:read",
  "POST /imports/:id/preview": "imports:write",
  "POST /imports/:id/apply": "imports:write",
  "POST /imports/:id/cancel": "imports:write",
  "DELETE /imports/:id": "imports:write",
};

/** 精确豁免路径（健康检查 + 登录引导 + schema 文档） */
const EXEMPT = new Set([
  "/health",
  "/openapi.json",
  "/schema",
  "/schema.md",
  "/auth/status",
  "/auth/login",
  "/auth/bootstrap",
  "/workers/register",
  "/workers/heartbeat",
  // Browser WebSocket upgrades cannot reliably carry an Authorization header;
  // the route consumes a short-lived one-use ticket in its handler instead.
  "/ws",
  "/terminal-ws",
]);

/** 前缀豁免：Gateway、Job-scoped Control API 与内部流量审计回传各自使用独立短期 token 自鉴权。 */
const EXEMPT_PREFIXES = ["/gateway", "/control/v1/jobs", "/internal/traffic-audit/v1"];

function isExempt(routeUrl: string, rawPath: string): boolean {
  if (EXEMPT.has(routeUrl) || EXEMPT.has(rawPath)) return true;
  return EXEMPT_PREFIXES.some((p) => rawPath === p || rawPath.startsWith(p + "/"));
}

function requiredScope(method: string, routeUrl: string): string | null {
  const key = `${method} ${routeUrl}`;
  if (key in ROUTE_SCOPES) return ROUTE_SCOPES[key];
  return method === "GET" ? null : "admin";
}

/** Expose the route-scope lookup for contract tests and generated API checks. */
export function requiredScopeForRoute(method: string, routeUrl: string): string | null {
  return requiredScope(method, routeUrl);
}

export function actorHasScope(actor: Actor, scope: string | null): boolean {
  if (!scope) return true;
  // Management implies the corresponding asset/image read capability.
  if (scope === "images:read" && actor.scopes.includes("images:manage")) return true;
  if ((scope === "assets:read" || scope === "assets:write") && actor.scopes.includes("assets:manage")) return true;
  return actor.scopes.includes("admin") || actor.scopes.includes(scope);
}

function deny(reply: FastifyReply, code: number, error: string) {
  return reply.code(code).send({ error });
}

export async function authHook(req: FastifyRequest, reply: FastifyReply): Promise<unknown> {
  const rawPath = (req.url ?? "").split("?")[0];
  const routeUrl = req.routeOptions?.url ?? rawPath;
  if (isExempt(routeUrl, rawPath)) return;

  // §7.2：认证失败与越权必须进审计（不写 Authorization 头/Token 本体）
  const denyAudited = (code: number, error: string, errorCode: string) => {
    inc("deepsonar_api_auth_failed_total", { reason: errorCode });
    void audit(req, {
      action: code === 401 ? "auth.failed" : "auth.denied",
      resourceType: "route",
      resourceId: `${req.method} ${routeUrl}`,
      result: "denied",
      errorCode,
    });
    return deny(reply, code, error);
  };

  const header = req.headers.authorization ?? "";
  const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";

  // Level A 回环：未强制鉴权时无 internal；若带了 Bearer 仍解析真实主体（便于本地调试用户登录）
  if (!config.auth.required && !token) {
    req.actor = INTERNAL;
    return;
  }

  if (!token) return denyAudited(401, "缺少 Authorization: Bearer <token>", "missing_token");

  let actor: Actor | null = null;

  // 引导管理员（环境变量，不落库；用于首次创建 DB token / 应急）
  if (config.auth.adminToken && token === config.auth.adminToken) {
    actor = { type: "bootstrap_admin", id: null, name: "bootstrap_admin", projectId: null, scopes: ["admin"] };
  } else if (token.startsWith("deepsonar_user_")) {
    // 用户会话
    const sess = await resolveSessionToken(token);
    if (!sess) {
      if (!config.auth.required) {
        req.actor = INTERNAL;
        return;
      }
      return denyAudited(401, "会话无效或已过期", "bad_session");
    }
    req.authenticatedSessionId = sess.sessionId;
    actor = {
      type: "user",
      id: sess.user.id,
      name: sess.user.username,
      projectId: null,
      scopes: sess.scopes,
      role: sess.user.role,
    };
  } else {
    const m = token.match(/^deepsonar_[a-z0-9]+_([0-9a-f]{8})_[A-Za-z0-9_-]{16,}$/);
    if (!m) {
      if (!config.auth.required) {
        req.actor = INTERNAL;
        return;
      }
      return denyAudited(401, "token 格式非法", "bad_format");
    }
    const [row] = await sql`
      SELECT id, name, project_id, token_hash, scopes, expires_at, revoked_at
      FROM api_tokens WHERE token_prefix = ${m[1]}`;
    if (!row) {
      if (!config.auth.required) {
        req.actor = INTERNAL;
        return;
      }
      return denyAudited(401, "token 不存在或已吊销", "unknown_token");
    }
    const a = Buffer.from(row.token_hash as string, "utf8");
    const b = Buffer.from(hashToken(token), "utf8");
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      if (!config.auth.required) {
        req.actor = INTERNAL;
        return;
      }
      return denyAudited(401, "token 校验失败", "hash_mismatch");
    }
    if (row.revoked_at) return denyAudited(401, "token 已吊销", "revoked");
    if (row.expires_at && new Date(row.expires_at as string).getTime() < Date.now()) {
      return denyAudited(401, "token 已过期", "expired");
    }
    actor = {
      type: "api_token",
      id: row.id as string,
      name: row.name as string,
      projectId: (row.project_id as string | null) ?? null,
      scopes: (row.scopes as string[]) ?? [],
    };
    // 最近使用记录（失败不影响请求）
    const actorId = actor.id;
    void sql`UPDATE api_tokens SET last_used_at = now(), last_ip = ${req.ip} WHERE id = ${actorId}`.catch((err) => warnSwallowedError("auth", "update_api_token_last_used", err, { actorId }));
  }

  let scope = requiredScope(req.method, routeUrl);
  if (scope === "report:read") {
    const reportId = (req.params as { id?: string } | undefined)?.id;
    const [report] = reportId
      ? await sql`
          SELECT fr.id AS finding_report_id
          FROM (SELECT 1) anchor
          LEFT JOIN task_reports tr ON tr.id::text = ${reportId}
          LEFT JOIN finding_reports fr ON fr.id::text = ${reportId}
          WHERE tr.id IS NOT NULL OR fr.id IS NOT NULL`
      : [];
    scope = report?.finding_report_id ? "findings:read" : "tasks:read";
  }
  if (config.auth.required && !actorHasScope(actor, scope)) {
    return denyAudited(403, `scope 不足：需要 ${scope ?? "认证"}`, "insufficient_scope");
  }

  // 项目限定 token：/projects/:id 必须匹配。onRequest 可能尚未填 params，
  // 或 routeOptions.url 回退成真实路径，因此同时认 params 与 raw path。
  if (actor.projectId) {
    const fromParams = routeUrl.startsWith("/projects/:id")
      ? (req.params as { id?: string } | undefined)?.id
      : undefined;
    const fromPath = rawPath.match(/^\/projects\/([^/]+)/)?.[1];
    const pid = fromParams ?? fromPath;
    if (pid && pid !== actor.projectId) {
      inc("deepsonar_api_auth_failed_total", { reason: "project_mismatch" });
      void audit(req, {
        action: "auth.denied",
        resourceType: "route",
        resourceId: `${req.method} ${routeUrl}`,
        result: "denied",
        errorCode: "project_mismatch",
      });
      return reply.code(403).send({
        error: "token 仅限项目 " + actor.projectId,
        error_code: PROJECT_MISMATCH,
      });
    }
  }

  req.actor = actor;
}
