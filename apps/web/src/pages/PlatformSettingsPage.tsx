import { Navigate, NavLink, useParams } from "react-router-dom";
import { SettingsPanel, type GlobalSettingsSection } from "../SettingsPanel";
import { useAuth } from "../auth";
import { canAccessAnyScope } from "../permissions";
import { PageHeader } from "../ui";

const SECTIONS: Record<string, {
  title: string;
  section: GlobalSettingsSection;
  scopes: string[];
}> = {
  access: {
    title: "安全与访问",
    section: "access",
    scopes: ["projects:read", "tokens:manage"],
  },
  credentials: {
    title: "Provider 凭据",
    section: "credentials",
    scopes: ["agents:read"],
  },
  platform: {
    title: "配置中心与调度",
    section: "platform",
    scopes: ["agents:read", "exports:read", "imports:read"],
  },
};

export function PlatformSettingsPage() {
  const { me } = useAuth();
  const { section } = useParams<{ section: string }>();
  const config = section ? SECTIONS[section] : undefined;
  if (!config) return <Navigate to="/settings/access" replace />;

  return (
    <div className="flex h-full min-h-0 flex-col overflow-x-hidden overflow-y-auto">
      <div className="w-full max-w-[1320px] shrink-0 px-5 pt-7 sm:px-9 sm:pt-9">
        <PageHeader title={config.title} />
        <nav aria-label="平台设置分区" className="platform-settings-nav">
          {Object.entries(SECTIONS)
            .filter(([, item]) => canAccessAnyScope(me, item.scopes))
            .map(([key, item]) => (
              <NavLink
                key={key}
                to={`/settings/${key}`}
                className={({ isActive }) => (isActive ? "is-active" : "")}
              >
                {item.title}
              </NavLink>
            ))}
        </nav>
      </div>
      <div className="min-h-0 flex-none [&_.settings-content]:flex-none [&_.settings-content]:overflow-visible [&_.settings-panel]:h-auto">
        <SettingsPanel projectId={null} variant="page" globalSection={config.section} />
      </div>
    </div>
  );
}
