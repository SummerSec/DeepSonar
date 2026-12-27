import {
  ActivitySearch,
  ArrowLeftRight,
  BookOpen,
  ChevronRight,
  Database,
  Receipt,
  Settings,
  ShieldAlert,
  Target,
  type KubaiIconComponent,
} from "kubai-icons-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { NavLink, Outlet, useLocation, useMatch, useParams } from "react-router-dom";
import { api, type Project } from "../api";
import { SlidingTabPill } from "../components/interactions/ActionPrimitives";

type TabIcon = KubaiIconComponent;

const TABS: { to: string; label: string; icon: TabIcon }[] = [
  { to: "tasks", label: "任务", icon: Target },
  { to: "usage", label: "账本", icon: Receipt },
  { to: "findings", label: "报告", icon: ShieldAlert },
  { to: "traffic", label: "审计", icon: ActivitySearch },
  { to: "data", label: "数据", icon: Database },
  { to: "knowledge", label: "知识", icon: BookOpen },
  { to: "transfer", label: "导入导出", icon: ArrowLeftRight },
  { to: "settings", label: "设置", icon: Settings },
];

/** 项目工作区：提供轻量上下文与项目级分区；任务工作台保留最大画布空间。 */
export function ProjectLayout() {
  const { projectId } = useParams<{ projectId: string }>();
  const location = useLocation();
  const onCanvas = Boolean(useMatch("/projects/:projectId/tasks/:canvasId"));
  const [project, setProject] = useState<Project | null>(null);
  const navRef = useRef<HTMLElement>(null);
  const [edges, setEdges] = useState({ left: false, right: false });

  useEffect(() => {
    if (!projectId) return;
    const controller = new AbortController();
    api
      .projects(controller.signal)
      .then((ps) => {
        if (!controller.signal.aborted) setProject(ps.find((p) => p.id === projectId) ?? null);
      })
      .catch(() => {
        if (!controller.signal.aborted) setProject(null);
      });
    return () => controller.abort();
  }, [projectId]);

  const syncEdges = useCallback(() => {
    const node = navRef.current;
    if (!node) return;
    setEdges({
      left: node.scrollLeft > 2,
      right: node.scrollLeft + node.clientWidth < node.scrollWidth - 2,
    });
  }, []);

  const centerActiveTab = useCallback(() => {
    const node = navRef.current;
    if (!node) return;
    const active = node.querySelector<HTMLElement>('[aria-current="page"]');
    active?.scrollIntoView({ behavior: "instant", inline: "center", block: "nearest" });
    syncEdges();
  }, [syncEdges]);

  useEffect(() => {
    if (onCanvas) return;
    centerActiveTab();
    const node = navRef.current;
    if (!node || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      centerActiveTab();
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [onCanvas, location.pathname, centerActiveTab]);

  if (!projectId) return null;

  return (
    <div className="flex h-full min-h-0 flex-col">
      {!onCanvas && (
        <header className="project-layout-header mx-3 mt-3 flex shrink-0 flex-col items-stretch gap-2 rounded-[20px] bg-white/[.025] px-3 py-2 ring-1 ring-white/[.055] sm:min-h-14 sm:flex-row sm:items-center sm:gap-3 sm:px-4">
          <div className="flex min-w-0 shrink items-center gap-2">
            <span className="hidden shrink-0 text-[11px] text-zinc-500 sm:inline">项目</span>
            <ChevronRight size={11} trigger="none" className="hidden shrink-0 text-zinc-600 sm:block" />
            <div className="truncate text-[13px] font-medium text-zinc-200">
              {project?.name ?? "加载中…"}
            </div>
          </div>
          {project?.status === "archived" && <span className="hidden shrink-0 rounded-full bg-white/[.03] px-2 py-0.5 text-[11px] text-zinc-500 md:inline">已归档</span>}
          <div className="relative -mx-1 min-w-0 max-w-full sm:mx-0 sm:ml-auto">
            <nav
              ref={navRef}
              onScroll={syncEdges}
              aria-label="项目分区"
              className="theme-surface flex max-w-full items-center gap-1 overflow-x-auto rounded-full p-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
            >
              {TABS.map((t) => (
                <NavLink
                  key={t.to}
                  to={`/projects/${projectId}/${t.to}`}
                  className={({ isActive }) =>
                    `relative inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-3 py-1.5 text-[11px] transition-colors ${
                      isActive
                        ? "text-[var(--text-strong)]"
                        : "text-zinc-500 hover:bg-[var(--surface-hover)] hover:text-[var(--text)]"
                    }`
                  }
                >
                  {({ isActive }) => (
                    <>
                      {isActive && <SlidingTabPill layoutId="project-section-selection" />}
                      <span className="relative z-[1] inline-flex items-center gap-1.5">
                        <t.icon size={15} trigger="auto" />
                        {t.label}
                      </span>
                    </>
                  )}
                </NavLink>
              ))}
            </nav>
            {edges.left && <span aria-hidden="true" className="pointer-events-none absolute inset-y-1 left-1 w-6 rounded-l-full bg-gradient-to-r from-[var(--panel-raised)] to-transparent" />}
            {edges.right && <span aria-hidden="true" className="pointer-events-none absolute inset-y-1 right-1 w-6 rounded-r-full bg-gradient-to-l from-[var(--panel-raised)] to-transparent" />}
          </div>
        </header>
      )}
      <div className="min-h-0 flex-1 overflow-hidden">
        <Outlet context={{ projectId, project }} />
      </div>
    </div>
  );
}
