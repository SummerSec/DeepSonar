import { Link } from "react-router-dom";
import type { AuthMe } from "../api";
import { canAccessAnyScope } from "../permissions";

/** Project controls remain in the platform image catalog. */
export function ProjectRuntimeImageAuthority({ projectId, me }: { projectId: string; me: AuthMe | null }) {
  const canReadImages = canAccessAnyScope(me, ["images:read"])
    && (!me?.actor?.project_id || me.actor.project_id === projectId);
  return (
    <section className="ds-surface">
      <div className="ds-surface-head">
        <h3 className="ds-surface-title">运行镜像</h3>
        {canReadImages && (
          <Link className="secondary-button inline-flex" to={`/images?project_id=${encodeURIComponent(projectId)}`}>
            管理本项目可用镜像
          </Link>
        )}
      </div>
      <div className="ds-surface-body">
        <p className="ds-field-hint">
          默认跟随平台全局角色镜像并自动追随平台最新可信版本；如需排除官方镜像或启用第三方镜像，请前往平台「镜像」页按项目配置。
        </p>
      </div>
    </section>
  );
}
