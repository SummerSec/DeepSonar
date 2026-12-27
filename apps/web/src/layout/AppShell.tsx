import { X } from "@phosphor-icons/react";
import {
  Activity,
  ActivitySearch,
  ArrowLeftRight,
  BookOpen,
  Bot,
  ChevronLeft,
  ChevronRight,
  Database,
  Folder,
  Key,
  Layers,
  LogOut,
  Monitor,
  Moon,
  Radar,
  Receipt,
  Search,
  Settings,
  ShieldAlert,
  ShieldCheck,
  Smartphone,
  Store,
  Sun,
  Target,
  User,
  type KubaiIconComponent,
} from "kubai-icons-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { NavLink, Outlet, useLocation, useMatch, useNavigate } from "react-router-dom";
import { api } from "../api";
import { useAuth } from "../auth";
import { resolveRailAuthPresentation } from "../auth-status";
import { DeepSonarMark } from "../components/DeepSonarMark";
import { canAccessAnyScope } from "../permissions";
import { warmupNotice, type WarmupHealth, formatHealthOpenSandbox, healthOpenSandboxDegraded, type HealthOpenSandbox } from "../health-status";
import { formatHealthVersion, githubReleaseUrlForVersion } from "../product-version";
import { platformClaimsBanner, type PlatformClaimsStatus } from "../platform-claims";
import { platformUpdatePrompt, type PlatformUpdateStatus } from "../platform-updates";
import { chooseAppearance, nextAppearance, readAppearance } from "../accent-themes";
import { motion } from "motion/react";
import { EFFECTS, chooseEffect, nextEffect, readEffect } from "../material";
import { GlidingTooltipScope, useGlidingTooltip } from "../components/interactions/GlidingTooltipBar";

type Icon = KubaiIconComponent;

const WORKSPACE_NAV: { to: string; end: boolean; label: string; caption: string; icon: Icon }[] = [
  { to: "/", end: true, label: "态势", caption: "全局风险与运行", icon: Radar },
  { to: "/projects", end: false, label: "项目", caption: "审计工作空间", icon: Folder },
  { to: "/traffic-audit", end: false, label: "审计", caption: "网络流量证据", icon: ActivitySearch },
];
const CAPABILITY_NAV: { to: string; end: boolean; label: string; caption: string; icon: Icon; scopes: string[] }[] = [
  { to: "/agents", end: false, label: "Agent", caption: "角色与能力", icon: Bot, scopes: ["agents:read"] },
  { to: "/agent-market", end: false, label: "市场", caption: "模板与模块", icon: Store, scopes: ["agents:read"] },
  { to: "/images", end: false, label: "镜像", caption: "可信运行环境", icon: Layers, scopes: ["images:read"] },
  { to: "/devices", end: false, label: "设备", caption: "真实设备准入", icon: Smartphone, scopes: ["tasks:read"] },
];
const PLATFORM_NAV: { to: string; label: string; caption: string; icon: Icon; scopes: string[] }[] = [
  { to: "/settings/access", label: "安全与访问", caption: "账号、用户与 Token", icon: ShieldCheck, scopes: ["tokens:manage"] },
  { to: "/settings/credentials", label: "凭据", caption: "Provider 密钥边界", icon: Key, scopes: ["agents:read"] },
  { to: "/settings/platform", label: "配置中心", caption: "运行时护栏与调度", icon: Database, scopes: ["agents:read", "exports:read"] },
];
const SECONDARY_COMMANDS = [
  { label: "跨项目发现", caption: "全局证据检索", to: "/findings", icon: ShieldAlert, group: "跨项目检索" },
  { label: "跨项目运行", caption: "调度与恢复队列", to: "/jobs", icon: Activity, group: "跨项目检索" },
  { label: "跨项目知识", caption: "全局记忆与 Skill 检索", to: "/knowledge", icon: BookOpen, group: "跨项目检索" },
  { label: "审计", caption: "跨项目网络流量证据", to: "/traffic-audit", icon: ActivitySearch, group: "跨项目检索" },
];
const PROJECT_TABS: { seg: string; label: string; caption: string; icon: Icon }[] = [
  { seg: "tasks", label: "任务", caption: "意图与交付闭环", icon: Target },
  { seg: "usage", label: "账本", caption: "用量与缓存命中", icon: Receipt },
  { seg: "findings", label: "报告", caption: "风险发现与交付结论", icon: ShieldAlert },
  { seg: "traffic", label: "审计", caption: "授权网络流量证据", icon: ActivitySearch },
  { seg: "data", label: "数据", caption: "项目共享数据与文件", icon: Database },
  { seg: "knowledge", label: "知识", caption: "记忆与 Skill", icon: BookOpen },
  { seg: "transfer", label: "导入导出", caption: "项目包导入与导出", icon: ArrowLeftRight },
  { seg: "settings", label: "设置", caption: "角色与规则覆盖", icon: Settings },
];

type EscapeEventLike = {
  key: string;
  defaultPrevented: boolean;
  preventDefault: () => void;
};

export function consumeAppShellEscape(
  event: EscapeEventLike,
  overlays: { commandOpen: boolean; menuOpen: boolean },
  closeCommand: () => void,
  closeMenu: () => void,
): boolean {
  if (event.key !== "Escape" || event.defaultPrevented) return false;
  if (overlays.commandOpen) {
    event.preventDefault();
    closeCommand();
    return true;
  }
  if (overlays.menuOpen) {
    event.preventDefault();
    closeMenu();
    return true;
  }
  return false;
}

function RailNavLink({
  to,
  end,
  label,
  caption,
  icon: IconComp,
  iconSize,
  compact = false,
  layoutId,
  onNavigate,
}: {
  to: string;
  end?: boolean;
  label: string;
  caption: string;
  icon: Icon;
  iconSize: number;
  compact?: boolean;
  layoutId: string;
  onNavigate?: () => void;
}) {
  const glide = useGlidingTooltip(label, caption, "right");
  return (
    <NavLink
      to={to}
      end={end}
      onClick={onNavigate}
      aria-label={label}
      title={onNavigate ? caption : undefined}
      className={({ isActive }) => `nav-item${compact ? " compact" : ""} ${isActive ? "is-active" : ""}`}
      {...glide}
    >
      {({ isActive }) => (
        <>
          {isActive && <motion.span aria-hidden="true" className="selection-bed" layoutId={layoutId} />}
          <span className="nav-icon"><IconComp size={iconSize} trigger="auto" /></span>
          <span className="nav-copy"><strong>{label}</strong></span>
        </>
      )}
    </NavLink>
  );
}

function MainNav({ projectId, onNavigate }: { projectId?: string; onNavigate?: () => void }) {
  const { me } = useAuth();
  const capabilityNav = CAPABILITY_NAV.filter((item) => canAccessAnyScope(me, item.scopes));
  const groups = projectId
    ? ([["工作空间", WORKSPACE_NAV]] as const)
    : ([["工作空间", WORKSPACE_NAV], ["能力", capabilityNav]] as const);
  return <nav className="app-nav" aria-label="主导航">
    {groups.map(([group, items]) =>
      items.length > 0 && <div key={group}>
        <div className="nav-group-label">{group}</div>
        {items.map((item) => (
          <RailNavLink
            key={item.to}
            to={item.to}
            end={item.end}
            label={item.label}
            caption={item.caption}
            icon={item.icon}
            iconSize={22}
            layoutId={onNavigate ? "mobile-nav" : "desktop-nav"}
            onNavigate={onNavigate}
          />
        ))}
      </div>)}
    {projectId && <div className="project-nav">
      <div className="nav-group-label">当前项目</div>
      {PROJECT_TABS.map((item) => (
        <RailNavLink
          key={item.seg}
          to={`/projects/${projectId}/${item.seg}`}
          label={item.label}
          caption={item.caption}
          icon={item.icon}
          iconSize={20}
          compact
          layoutId={onNavigate ? "mobile-project-nav" : "desktop-project-nav"}
          onNavigate={onNavigate}
        />
      ))}
    </div>}
  </nav>;
}

function useSchedulerHealth() {
  const { me } = useAuth();
  const [images, setImages] = useState<WarmupHealth | null>(null);
  const [version, setVersion] = useState<string | null>(null);
  const [openSandbox, setOpenSandbox] = useState<HealthOpenSandbox | null>(null);
  useEffect(() => {
    let cancelled = false;
    setImages(null);
    let latest = 0;
    let applied = 0;
    const tick = () => {
      const sequence = ++latest;
      api.health(canAccessAnyScope(me, ["tasks:read"]))
        .then((health) => {
          if (cancelled || sequence <= applied) return;
          applied = sequence;
          setImages(health.runtime_images ?? null);
          setVersion(formatHealthVersion(health.version));
          setOpenSandbox(health.opensandbox ?? null);
        })
        .catch(() => {
          if (!cancelled && sequence > applied) { applied = sequence; setImages(null); }
        });
    };
    tick();
    const timer = window.setInterval(tick, 5000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [me]);
  return { version, openSandbox, notice: warmupNotice(images) };
}

/** #740: poll the persistent platform claim gate so every page shows the global pause banner. */
function usePlatformClaims() {
  const { me } = useAuth();
  const canRead = canAccessAnyScope(me, ["tasks:read"]);
  const [status, setStatus] = useState<PlatformClaimsStatus | null>(null);
  useEffect(() => {
    if (!canRead) {
      setStatus(null);
      return;
    }
    let cancelled = false;
    const tick = () => {
      api.platformClaims()
        .then((next) => { if (!cancelled) setStatus(next); })
        .catch(() => { /* keep the last known state; the banner is advisory */ });
    };
    tick();
    const timer = window.setInterval(tick, 15000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [canRead]);
  return status;
}


/** #740 slice 2: admin-only platform version prompt (never shown to non-admins). */
function usePlatformUpdates() {
  const { me } = useAuth();
  const canAdmin = canAccessAnyScope(me, ["admin"]);
  const [status, setStatus] = useState<PlatformUpdateStatus | null>(null);
  useEffect(() => {
    if (!canAdmin) {
      setStatus(null);
      return;
    }
    let cancelled = false;
    const tick = () => {
      api.platformUpdates()
        .then((next) => { if (!cancelled) setStatus(next); })
        .catch(() => { /* advisory only */ });
    };
    tick();
    const timer = window.setInterval(tick, 60000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [canAdmin]);
  return status;
}

function PlatformUpdatePromptView({ status }: { status: PlatformUpdateStatus | null }) {
  const prompt = platformUpdatePrompt(status);
  if (!prompt) return null;
  const tone = prompt.kind === "error"
    ? "bg-rose-400/[.08] ring-rose-300/25 text-rose-200"
    : "bg-sky-400/[.08] ring-sky-300/25 text-sky-200";
  return <section role="status" aria-live="polite" aria-label="平台版本更新" className={`relative z-20 mx-3 mt-3 rounded-2xl px-4 py-2 ring-1 ${tone}`}>
    <strong className="block text-sm font-medium">{prompt.title}</strong>
    <small className="block text-xs text-zinc-400">{prompt.detail}</small>
    {prompt.changelog_url && (
      <a href={prompt.changelog_url} target="_blank" rel="noreferrer noopener" className="mt-1 inline-block text-xs text-sky-300 underline-offset-2 hover:underline">
        查看 changelog
      </a>
    )}
  </section>;
}

function PlatformClaimsBannerView({ status }: { status: PlatformClaimsStatus | null }) {
  const banner = platformClaimsBanner(status);
  if (!banner) return null;
  return <section role="status" aria-live="polite" aria-label="平台领取暂停" className="relative z-20 mx-3 mt-3 rounded-2xl bg-amber-400/[.08] px-4 py-2 ring-1 ring-amber-300/25">
    <strong className="block text-sm font-medium text-amber-200">{banner.title}</strong>
    <small className="block text-xs text-zinc-400">{banner.detail}</small>
    {banner.note && <small className="block text-xs text-zinc-500">说明：{banner.note}</small>}
  </section>;
}

export function AppShell() {
  const projectMatch = useMatch("/projects/:projectId/*");
  const projectId = projectMatch?.params.projectId;
  const schedulerHealth = useSchedulerHealth();
  const { notice } = schedulerHealth;
  const platformClaims = usePlatformClaims();
  const platformUpdates = usePlatformUpdates();
  const versionLabel = schedulerHealth.version ?? "—";
  const versionHref = githubReleaseUrlForVersion(schedulerHealth.version);
  const openSandboxLabel = formatHealthOpenSandbox(schedulerHealth.openSandbox);
  const statusLabel = openSandboxLabel ? `${versionLabel} · ${openSandboxLabel}` : versionLabel;
  const versionMark = versionHref ? (
    <a
      href={versionHref}
      target="_blank"
      rel="noreferrer noopener"
      className="rail-version-link"
      title="在 GitHub 查看此版本"
    >
      {versionLabel}
    </a>
  ) : versionLabel;
  const statusDegraded = healthOpenSandboxDegraded(schedulerHealth.openSandbox);
  const statusTitle = schedulerHealth.openSandbox?.domain
    ? `${statusLabel} · ${schedulerHealth.openSandbox.domain}`
    : statusLabel;
  const [menuOpen, setMenuOpen] = useState(false);
  const [commandOpen, setCommandOpen] = useState(false);
  const menuOpenRef = useRef(menuOpen);
  const commandOpenRef = useRef(commandOpen);
  menuOpenRef.current = menuOpen;
  commandOpenRef.current = commandOpen;
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem("deepsonar:rail") === "collapsed");
  const [appearance, setAppearance] = useState(readAppearance);
  const [effect, setEffect] = useState(readEffect);
  const AppearanceIcon = { system: Monitor, light: Sun, dark: Moon }[appearance];
  const appearanceLabels = { system: "跟随系统", light: "浅色", dark: "深色" } as const;
  const upcomingAppearance = nextAppearance(appearance);
  const appearanceHint = `外观：${appearanceLabels[appearance]}（点击切换为${appearanceLabels[upcomingAppearance]}）`;
  const upcomingEffect = nextEffect(effect);
  const effectHint = `光感：${EFFECTS[effect]}（点击切换为${EFFECTS[upcomingEffect]}）`;
  const picker = <div className="display-settings">
    <button
      type="button"
      className="appearance-toggle"
      data-glass="ultra-thin"
      title={appearanceHint}
      aria-label={appearanceHint}
      onClick={() => { chooseAppearance(upcomingAppearance); setAppearance(upcomingAppearance); }}
    >
      <AppearanceIcon size={18} trigger="auto" aria-hidden="true" />
    </button>
    <button
      type="button"
      className="effect-trigger"
      data-glass="ultra-thin"
      title={effectHint}
      aria-label={effectHint}
      onClick={() => { chooseEffect(upcomingEffect); setEffect(upcomingEffect); }}
    >
      光感<span>{EFFECTS[effect]}</span>
    </button>
  </div>;
  const location = useLocation();
  const navigate = useNavigate();
  useEffect(() => setMenuOpen(false), [location.pathname]);
  useEffect(() => { localStorage.setItem("deepsonar:rail", collapsed ? "collapsed" : "expanded"); }, [collapsed]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") { event.preventDefault(); setCommandOpen((value) => !value); }
      consumeAppShellEscape(
        event,
        { commandOpen: commandOpenRef.current, menuOpen: menuOpenRef.current },
        () => setCommandOpen(false),
        () => setMenuOpen(false),
      );
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  return <div className="app-frame">
    <a href="#main-content" className="skip-link">跳到主要内容</a>
    <aside className={`desktop-rail surface-shell ${collapsed ? "is-collapsed" : ""}`}>
      <div className="rail-core surface-core">
        <div className="brand-lockup">
          <div className="brand-mark"><DeepSonarMark /></div>
          <div className="brand-copy">
            <strong>DeepSonar</strong>
          </div>
        </div>
        <button type="button" className="command-trigger" data-glass="thin" onClick={() => setCommandOpen(true)} title="打开命令菜单">
          <Search size={15} trigger="auto" />
          <span>搜索与跳转</span>
          <kbd>⌘ K</kbd>
        </button>
        <GlidingTooltipScope enabled={collapsed}>
          <MainNav projectId={projectId} />
        </GlidingTooltipScope>
        {picker}
        <UserRailFooter collapsed={collapsed} />
        <div className={`rail-status${statusDegraded ? " is-degraded" : ""}`} title={statusTitle}>
          <span className="deepsonar-live-dot" />
          <div>
            <strong>调度器</strong>
            <small>{versionMark}{openSandboxLabel ? ` · ${openSandboxLabel}` : ""}</small>
          </div>
        </div>
      </div>
      <button
        type="button"
        className="rail-collapse"
        onClick={() => setCollapsed((value) => !value)}
        aria-label={collapsed ? "展开导航" : "收起导航"}
        aria-expanded={!collapsed}
        title={collapsed ? "展开导航" : "收起导航"}
      >
        {collapsed ? <ChevronRight size={18} trigger="auto" /> : <ChevronLeft size={18} trigger="auto" />}
        <span className="rail-collapse-label">{collapsed ? "展开" : "收起"}</span>
      </button>
    </aside>

    <header className="mobile-island" data-glass="regular"><div className="brand-lockup compact"><div className="brand-mark"><DeepSonarMark /></div><div className="brand-copy"><strong>DeepSonar</strong><span>深流循迹</span></div></div><button type="button" className="mobile-search" onClick={() => setCommandOpen(true)} aria-label="搜索与跳转"><Search size={17} trigger="auto" /></button><button type="button" className={`menu-trigger ${menuOpen ? "is-open" : ""}`} onClick={() => setMenuOpen((value) => !value)} aria-label={menuOpen ? "关闭导航" : "打开导航"} aria-expanded={menuOpen}><span /><span /></button></header>
    <div className={`mobile-menu ${menuOpen ? "is-open" : ""}`} aria-hidden={!menuOpen} inert={!menuOpen}><div className="mobile-menu-head">{picker}<button type="button" onClick={() => setMenuOpen(false)} aria-label="关闭"><X size={18} /></button></div><MainNav projectId={projectId} onNavigate={() => setMenuOpen(false)} /><UserRailFooter collapsed={false} /><div className={`mobile-menu-foot${statusDegraded ? " is-degraded" : ""}`} title={statusTitle}><span className="deepsonar-live-dot" /> 调度器在线 {versionMark}{openSandboxLabel ? ` · ${openSandboxLabel}` : ""}</div></div>
    {commandOpen && <CommandMenu projectId={projectId} onClose={() => setCommandOpen(false)} onNavigate={(to) => { navigate(to); setCommandOpen(false); }} />}
    <main id="main-content" className="app-stage">
      {notice && <section aria-label="运行环境准备进度" className="warmup-notice">
        <strong role="status">{notice.title}</strong>
        <span>{notice.details}</span>
        {!notice.failed && notice.percent !== null &&
          <progress aria-label="镜像下载进度" value={notice.percent} max={100} />}
      </section>}
      <PlatformClaimsBannerView status={platformClaims} />
      <PlatformUpdatePromptView status={platformUpdates} />
      <div className="relative min-h-0 flex-1"><Outlet /></div>
    </main>
  </div>;
}

function UserRailFooter({ collapsed }: { collapsed: boolean }) {
  const { user, me, loading, status, statusError, logout } = useAuth();
  const navigate = useNavigate();
  const railAuth = resolveRailAuthPresentation({ loading, status, error: statusError });
  if (railAuth.kind !== "session") {
    return (
      <div
        className={`rail-user ${railAuth.className}`}
        title={railAuth.title}
        role={railAuth.kind === "error" ? "alert" : undefined}
      >
        {!collapsed && <span>{railAuth.label}</span>}
        {collapsed && <span className="rail-user-dot" aria-hidden />}
        <button type="button" title="平台设置" className="rail-user-logout" onClick={() => navigate("/settings/access")}><Settings size={14} trigger="auto" /></button>
      </div>
    );
  }
  const label = user?.display_name || user?.username || me?.actor?.name || "已登录";
  const role = user?.role || me?.actor?.role || me?.actor?.type || "";
  return (
    <div className={`rail-user ${collapsed ? "is-collapsed" : ""}`}>
      <User size={14} trigger="none" className="shrink-0 text-zinc-500" />
      {!collapsed && (
        <div className="rail-user-meta">
          <div className="truncate text-[12px] font-medium text-zinc-300">{label}</div>
          {role && role.toLowerCase() !== label.toLowerCase() && (
            <div className="truncate font-mono text-[10px] text-zinc-500">{role}</div>
          )}
        </div>
      )}
      <button
        type="button"
        title="账号与安全"
        className="rail-user-logout"
        onClick={() => navigate("/settings/access?tab=account")}
      >
        <Settings size={14} trigger="auto" />
      </button>
      <button
        type="button"
        title="退出登录"
        className="rail-user-logout"
        onClick={async () => {
          await logout();
          navigate("/login");
        }}
      >
        <LogOut size={14} trigger="auto" />
      </button>
    </div>
  );
}

function CommandMenu({ projectId, onClose, onNavigate }: { projectId?: string; onClose: () => void; onNavigate: (to: string) => void }) {
  const { me } = useAuth();
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const capabilityNav = CAPABILITY_NAV.filter((item) => canAccessAnyScope(me, item.scopes));
  const platformNav = PLATFORM_NAV.filter((item) => canAccessAnyScope(me, item.scopes));
  const commands = useMemo(() => [
    ...WORKSPACE_NAV.map((item) => ({ label: item.label, caption: item.caption, to: item.to, icon: item.icon, group: "工作空间" })),
    ...capabilityNav.map((item) => ({ label: item.label, caption: item.caption, to: item.to, icon: item.icon, group: "能力" })),
    ...SECONDARY_COMMANDS,
    ...platformNav.map((item) => ({ ...item, group: "平台治理" })),
    ...(projectId ? PROJECT_TABS.map((item) => ({ label: item.label, caption: item.caption, to: `/projects/${projectId}/${item.seg}`, icon: item.icon, group: "当前项目" })) : []),
  ], [capabilityNav, platformNav, projectId]);
  const filtered = commands.filter((item) => `${item.label}${item.caption}${item.group}`.toLowerCase().includes(query.trim().toLowerCase()));
  useEffect(() => { inputRef.current?.focus(); }, []);
  useEffect(() => setActive(0), [query]);
  return (
    <div
      className="command-layer overflow-y-auto overscroll-contain"
    >
      <button className="absolute inset-0" type="button" aria-label="关闭搜索" onClick={onClose} />
      <section
        data-glass="thick"
        className="command-panel relative flex max-h-[calc(100dvh-2rem)] min-h-0 min-w-0 flex-col"
        role="dialog"
        aria-modal="true"
        aria-label="搜索与跳转"
      >
        <div className="command-input min-w-0 shrink-0">
          <Search size={18} trigger="none" />
          <input
            ref={inputRef}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "ArrowDown") {
                event.preventDefault();
                setActive((value) => Math.min(value + 1, filtered.length - 1));
              }
              if (event.key === "ArrowUp") {
                event.preventDefault();
                setActive((value) => Math.max(value - 1, 0));
              }
              if (event.key === "Enter" && filtered[active]) onNavigate(filtered[active].to);
            }}
            placeholder="搜索页面、任务入口或配置…"
            aria-label="搜索命令"
          />
          <kbd>ESC</kbd>
        </div>
        <div className="command-results min-h-0">
          {filtered.length ? (
            filtered.map((item, index) => (
              <button type="button"
                key={item.to}
                className={index === active ? "is-active" : ""}
                onMouseEnter={() => setActive(index)}
                onClick={() => onNavigate(item.to)}
              >
                <span className="command-icon"><item.icon size={20} trigger="auto" /></span>
                <span><strong>{item.label}</strong><small>{item.caption}</small></span>
                <em>{item.group}</em>
              </button>
            ))
          ) : (
            <div className="command-empty">没有匹配的入口</div>
          )}
        </div>
        <footer className="shrink-0 flex-wrap">
          <span>↑↓ 选择</span><span>↵ 打开</span><span>Esc 关闭</span>
        </footer>
      </section>
    </div>
  );
}
