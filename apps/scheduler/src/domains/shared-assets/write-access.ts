import type { FastifyRequest } from "fastify";
import type { ISql } from "postgres";
import { actorHasScope } from "../../auth.js";
import { projectScopeAllows } from "../../project-scope.js";

// 前置检查用于尽早拒绝。事务持有共享锁直到提交，权限更新与版本、审计有确定的先后顺序。
export async function lockAssetWriteAccess(
  tx: ISql, req: FastifyRequest, scope: string, projectId: string | null, needsRead: boolean,
) {
  const deny = () => new Error("asset_scope_forbidden");
  let actor = req.actor;
  if (!actor) throw deny();
  // 新建遇到重名也可能返回版本提示，不能在读取权已收回后沿用请求开始时的权限。
  const requireRead = needsRead || actorHasScope(actor, "assets:read");
  if (actor.type === "api_token") {
    const [token] = await tx`SELECT scopes,project_id FROM api_tokens
      WHERE id=${actor.id} AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at>clock_timestamp()) FOR SHARE`;
    if (!token || token.project_id !== actor.projectId) throw deny();
    actor = { ...actor, scopes: token.scopes as string[] };
  } else if (actor.type === "user") {
    const [live] = await tx`SELECT u.role FROM users u JOIN user_sessions s ON s.user_id=u.id
      WHERE u.id=${actor.id} AND u.status='active' AND s.id=${req.authenticatedSessionId ?? null}
        AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp() FOR SHARE OF u,s`;
    if (!live || live.role !== actor.role) throw deny();
  }
  if (actor.role === "viewer" || !actorHasScope(actor, "assets:write") || (requireRead && !actorHasScope(actor, "assets:read"))) {
    throw deny();
  }
  if (scope !== "platform") {
    if (!projectId || !projectScopeAllows(actor.projectId, projectId)) throw deny();
    return;
  }
  if (actor.role !== "admin" && !actorHasScope(actor, "admin")) throw deny();
  if (actor.projectId) {
    const [policy] = await tx`SELECT platform_enabled FROM shared_asset_project_policies
      WHERE project_id=${actor.projectId} FOR SHARE`;
    if (policy?.platform_enabled !== true) throw deny();
  }
}
