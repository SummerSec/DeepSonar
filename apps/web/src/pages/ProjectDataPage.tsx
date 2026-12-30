import { Database, Layers, ShieldCheck } from "kubai-icons-react";
import { useParams, useSearchParams } from "react-router-dom";
import { useAuth } from "../auth";
import { SlidingTabPill } from "../components/interactions/ActionPrimitives";
import { ProjectCoveragePanel } from "../components/ProjectCoveragePanel";
import { ProjectWorkspaceSnapshotsPanel } from "../components/ProjectWorkspaceSnapshotsPanel";
import { canAccessAnyScope } from "../permissions";
import { SharedAssetsPanel } from "../SharedAssetsPanel";
import { EmptyState, PageHeader } from "../ui";

type ProjectDataView = "assets" | "snapshots" | "coverage";

const VIEW_TABS: ReadonlyArray<{
  key: ProjectDataView;
  label: string;
  requiredScope: "assets:read" | "tasks:read";
  icon: typeof Database;
}> = [
  { key: "assets", label: "复用工件", requiredScope: "assets:read", icon: Database },
  { key: "snapshots", label: "工作区快照", requiredScope: "assets:read", icon: Layers },
  { key: "coverage", label: "项目覆盖面", requiredScope: "tasks:read", icon: ShieldCheck },
];

function isProjectDataView(value: string | null): value is ProjectDataView {
  return value === "assets" || value === "snapshots" || value === "coverage";
}

/** 项目数据工作台：复用工件、工作区快照与项目覆盖面三视图。 */
export function ProjectDataPage() {
  const { projectId } = useParams<{ projectId: string }>();
  const [searchParams, setSearchParams] = useSearchParams();
  const { me } = useAuth();

  if (!projectId) return null;

  const canReadAssets = canAccessAnyScope(me, ["assets:read"]);
  const canReadTasks = canAccessAnyScope(me, ["tasks:read"]);

  const accessByView: Record<ProjectDataView, boolean> = {
    assets: canReadAssets,
    snapshots: canReadAssets,
    coverage: canReadTasks,
  };

  const firstAuthorized = VIEW_TABS.find((t) => accessByView[t.key])?.key ?? null;
  const requestedRaw = searchParams.get("view");
  const requestedView = isProjectDataView(requestedRaw) ? requestedRaw : null;
  const activeView: ProjectDataView = requestedView ?? firstAuthorized ?? "assets";
  const activeAllowed = accessByView[activeView];
  const activeTab = VIEW_TABS.find((t) => t.key === activeView)!;

  function selectView(next: ProjectDataView) {
    const updated = new URLSearchParams(searchParams);
    updated.set("view", next);
    setSearchParams(updated, { replace: true });
  }

  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden">
      <div className="ds-settings-page-head">
        <PageHeader title="项目数据" />
        <div
          role="tablist"
          aria-label="项目数据视图"
          className="mt-3 inline-flex max-w-full items-center gap-1 overflow-x-auto rounded-full border border-[var(--line)] bg-[var(--panel-raised)] p-1"
        >
          {VIEW_TABS.map((tab) => {
            const selected = tab.key === activeView;
            const Icon = tab.icon;
            return (
              <button
                key={tab.key}
                type="button"
                role="tab"
                aria-selected={selected}
                onClick={() => selectView(tab.key)}
                className={`relative inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-3 py-1.5 text-[12px] transition-colors ${
                  selected
                    ? "text-[var(--text-strong)]"
                    : "text-[var(--muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--text)]"
                }`}
              >
                {selected && <SlidingTabPill layoutId="project-data-view-pill" />}
                <span className="relative z-[1] inline-flex items-center gap-1.5">
                  <Icon size={14} trigger="auto" />
                  <span>{tab.label}</span>
                </span>
              </button>
            );
          })}
        </div>
      </div>
      <div className="ds-settings-page-body min-h-0 flex-1 overflow-y-auto pb-10">
        {!activeAllowed ? (
          <EmptyState
            title={`无权查看${activeTab.label}`}
            hint={`需要 ${activeTab.requiredScope} 权限。`}
          />
        ) : activeView === "assets" ? (
          <SharedAssetsPanel projectId={projectId} />
        ) : activeView === "snapshots" ? (
          <ProjectWorkspaceSnapshotsPanel key={projectId} projectId={projectId} />
        ) : (
          <ProjectCoveragePanel key={projectId} projectId={projectId} />
        )}
      </div>
    </div>
  );
}
