import { UploadSimple } from "@phosphor-icons/react";
import { CircleCheck, Download, Library, TriangleAlert } from "kubai-icons-react";
import { useEffect, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { SettingsPanel } from "../SettingsPanel";
import { AGENT_PACK_MAX_BYTES, OFFICIAL_AGENT_PACKS, canInstallAgentPack, parseAgentPack, type AgentPack } from "../agent-marketplace";
import { api, type AgentRole } from "../api";
import { useAuth } from "../auth";
import { PageHeader, PageSkeleton } from "../ui";

type MarketTab = "catalog" | "modules";

export function AgentMarketplacePage() {
  const { me } = useAuth();
  const [params, setParams] = useSearchParams();
  const tab: MarketTab = params.get("tab") === "modules" ? "modules" : "catalog";
  const [roles, setRoles] = useState<AgentRole[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [pendingPack, setPendingPack] = useState<AgentPack | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const canInstall = canInstallAgentPack(me);

  const reload = async () => {
    try {
      setRoles(await api.agentRoles());
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { void reload(); }, []);

  const install = async (pack: AgentPack) => {
    if (!canInstall) {
      setError("安装 Agent 配置需要 agents:write 权限");
      return;
    }
    setBusy(pack.name);
    setError(null);
    setNotice(null);
    let createdRoleId: string | null = null;
    try {
      let role = roles.find((item) => item.name === pack.name);
      if (!role) {
        role = await api.createRole({ name: pack.name, title: pack.title, description: pack.description });
        createdRoleId = role.id;
        setRoles((current) => current.some((item) => item.id === role!.id) ? current : [...current, role!]);
      }
      const current = (await api.globalRoleConfigs()).find((item) => item.role_id === role.id);
      await api.putGlobalRoleConfig(role.id, current ? {
        ...pack.config,
        config_files: current.config_files.map((item) => ({ path: item.path, content: item.content })),
      } : pack.config);
      setNotice(`${pack.title} ${pack.version} 已安装为全局缺省；既有本机凭据与 Provider 配置文件保持不变`);
      setPendingPack(null);
      await reload();
    } catch (cause) {
      let detail = cause instanceof Error ? cause.message : String(cause);
      if (createdRoleId) {
        try {
          await api.deleteRole(createdRoleId);
          setRoles((current) => current.filter((item) => item.id !== createdRoleId));
        } catch (rollbackCause) {
          detail += `；回滚新角色失败: ${rollbackCause instanceof Error ? rollbackCause.message : String(rollbackCause)}`;
        }
      }
      setError(detail);
    } finally {
      setBusy(null);
    }
  };

  const readPack = async (file: File | null) => {
    if (!file) return;
    setError(null);
    setNotice(null);
    try {
      if (file.size > AGENT_PACK_MAX_BYTES) throw new Error("Agent 配置包超过 256 KiB");
      setPendingPack(parseAgentPack(await file.text()));
    } catch (cause) {
      setPendingPack(null);
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (fileRef.current) fileRef.current.value = "";
    }
  };

  if (loading) return <PageSkeleton />;

  return (
    <div className="page-scroll">
      <PageHeader
        title="市场"
        actions={tab === "catalog" ? (
          <label className={`secondary-button ${!canInstall ? "pointer-events-none opacity-50" : ""}`} title="上传 deepsonar.agentpack/v1 JSON">
            <UploadSimple size={14} /> 上传配置包
            <input ref={fileRef} type="file" accept="application/json,.json,.agentpack,.deepsonar-agentpack" className="sr-only" disabled={!canInstall} onChange={(event) => void readPack(event.target.files?.[0] ?? null)} />
          </label>
        ) : undefined}
      />

      <div className="ds-segmented mb-5" role="tablist" aria-label="市场分区">
        {([
          ["catalog", "官方与本地包"],
          ["modules", "模块源"],
        ] as const).map(([key, label]) => (
          <button
            key={key}
            type="button"
            role="tab"
            aria-selected={tab === key}
            className="ds-segmented-btn"
            onClick={() => setParams(key === "catalog" ? {} : { tab: key })}
          >
            {label}
          </button>
        ))}
      </div>

      {error && <div role="alert" className="ds-inline-alert mb-4">{error}</div>}
      {notice && <div role="status" className="ds-inline-success mb-4">{notice}</div>}

      {tab === "modules" ? (
        <div className="[&_.ds-settings-content]:px-0 [&_.ds-settings-feedback]:px-0">
          <SettingsPanel projectId={null} variant="page" globalSection="modules" />
        </div>
      ) : (
        <>
          {pendingPack && (
            <section className="ds-surface mb-5 max-w-[1320px]">
              <div className="ds-surface-head">
                <h3 className="ds-surface-title text-[var(--badge-warn)]">
                  <TriangleAlert size={15} trigger="none" />
                  本地未验证包
                </h3>
                <button className="ds-primary-btn" disabled={busy !== null || !canInstall} onClick={() => void install(pendingPack)}>
                  <Download size={14} trigger="auto" /> {busy === pendingPack.name ? "安装中…" : "安装本地包"}
                </button>
              </div>
              <div className="ds-surface-body gap-1.5">
                <h2 className="text-[15px] font-medium text-[var(--text)]">
                  {pendingPack.title} <span className="font-mono text-[11px] text-[var(--muted)]">{pendingPack.version}</span>
                </h2>
                <p className="text-[13px] leading-5 text-[var(--muted)]">{pendingPack.description}</p>
                <p className="font-mono text-[11px] text-[var(--muted-soft)]">{pendingPack.publisher} / {pendingPack.name}</p>
              </div>
            </section>
          )}

          <div className="mb-3 flex max-w-[1320px] items-center gap-2 text-[12px] font-medium text-[var(--muted)]">
            <Library size={15} trigger="none" />
            <span>官方目录</span>
            <span className="ds-pill font-mono">{OFFICIAL_AGENT_PACKS.length}</span>
          </div>
          <div className="grid max-w-[1320px] grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
            {OFFICIAL_AGENT_PACKS.map((pack) => {
              const installed = roles.some((role) => role.name === pack.name);
              return (
                <article key={pack.name} className="ds-surface flex min-w-0 flex-col p-4">
                  <div className="flex items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-1 text-[11px] font-medium text-emerald-500">
                      <CircleCheck size={13} trigger="none" /> 官方
                    </span>
                    <span className="font-mono text-[11px] text-[var(--muted)]">v{pack.version}</span>
                  </div>
                  <h2 className="mt-2 truncate text-[14px] font-semibold text-[var(--text)]" title={pack.title}>{pack.title}</h2>
                  <p className="mt-1.5 line-clamp-2 text-[12px] leading-5 text-[var(--muted)]" title={pack.description}>{pack.description}</p>
                  <div className="mt-auto flex items-center justify-between gap-2 pt-3.5">
                    <span className="truncate font-mono text-[11px] text-[var(--muted)]">{[pack.name, pack.config.agent_cli].filter(Boolean).join(" · ")}</span>
                    <button
                      className={`${installed ? "secondary-button" : "primary-button"} !min-h-[30px] shrink-0 !px-2.5 !text-[12px]`}
                      disabled={busy !== null || !canInstall}
                      onClick={() => void install(pack)}
                    >
                      <Download size={13} trigger="auto" /> {busy === pack.name ? "安装中…" : installed ? "重新采用" : "采用"}
                    </button>
                  </div>
                </article>
              );
            })}
          </div>
          {!canInstall && <p className="mt-4 text-[12px] text-[var(--badge-warn)]">当前账号可浏览目录；安装需要 agents:write 权限。</p>}
        </>
      )}
    </div>
  );
}
