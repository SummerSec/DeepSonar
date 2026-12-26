import { FloppyDisk, Plus } from "@phosphor-icons/react";
import { useEffect, useRef, useState } from "react";
import { api, type ProjectSkillSourceBinding } from "../api";
import { useAuth } from "../auth";
import { canAccessAnyScope } from "../permissions";
import {
  describeSkillSourceReadiness,
  skillSourceRegisteredHint,
  skillSourceWritePermissionHint,
} from "../skill-source-readiness";
import { useOperationFeedback } from "../use-operation-feedback";
import { FeedbackNotice } from "../FeedbackNotice";
import { HelpTip } from "../ui";
import { SkillSourceCatalogActions } from "./SkillSourceCatalogActions";

type ProjectOwner = { projectId: string; active: boolean; request: number };
type DraftOverride = { enabled: boolean; name: string };
type PanelState = {
  owner: ProjectOwner;
  sources: ProjectSkillSourceBinding[];
  configured: boolean;
  overrides: Record<string, DraftOverride>;
  busy: boolean;
  loading: boolean;
  adding: boolean;
  newSource: { name: string; repo_url: string; branch: string };
};

function initialState(owner: ProjectOwner): PanelState {
  return {
    owner, sources: [], configured: false, overrides: {}, busy: false, loading: true,
    adding: false, newSource: { name: "", repo_url: "", branch: "main" },
  };
}

const TONE_CLASS: Record<string, string> = {
  ready: "border-emerald-800/60 text-emerald-300",
  pending: "border-amber-800/60 text-amber-300",
  blocked: "border-red-900/60 text-red-300",
  off: "border-ink-700 text-zinc-400",
};

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function ProjectSkillSourceAllowlistPanel({
  projectId,
  onSaved,
}: {
  projectId: string;
  onSaved?: () => void;
}) {
  const { message, kind, flash, clear } = useOperationFeedback(projectId);
  const loadFeedback = useOperationFeedback(projectId);
  const { me } = useAuth();
  const canProjectWrite = canAccessAnyScope(me, ["skills:write"]);
  const canManagePlatform = canProjectWrite && !me?.actor?.project_id;
  const permissionHint = skillSourceWritePermissionHint(canProjectWrite, canManagePlatform);
  const ownerRef = useRef<ProjectOwner>({ projectId, active: true, request: 0 });
  // Render-time identity fence: A → B → A creates three distinct owners, before effects run.
  if (ownerRef.current.projectId !== projectId) {
    ownerRef.current.active = false;
    ownerRef.current = { projectId, active: true, request: 0 };
  }
  const owner = ownerRef.current;
  const [state, setState] = useState(() => initialState(owner));
  if (state.owner !== owner) setState(initialState(owner));
  const view = state.owner === owner ? state : initialState(owner);
  const { sources, configured, overrides, busy, loading, adding, newSource } = view;
  const isCurrent = () => owner.active && ownerRef.current === owner;
  const update = (change: (current: PanelState) => PanelState) => {
    if (!isCurrent()) return;
    setState((current) => isCurrent() && current.owner === owner ? change(current) : current);
  };
  const setNewSource = (value: PanelState["newSource"]) => update((current) => ({ ...current, newSource: value }));

  const reload = async () => {
    if (!isCurrent()) return;
    const request = ++owner.request;
    update((current) => ({ ...current, loading: true }));
    try {
      const res = await api.projectSkillSources(owner.projectId);
      if (!isCurrent() || request !== owner.request) return;
      // Metadata refreshes never acknowledge or discard unsaved project flag overrides.
      update((current) => ({ ...current, configured: res.configured, sources: res.sources }));
      loadFeedback.clear();
    } catch (error) {
      if (isCurrent() && request === owner.request) loadFeedback.flash(`加载 Skill 源可用性失败：${errorText(error)}`, "error");
    } finally {
      if (isCurrent() && request === owner.request) update((current) => ({ ...current, loading: false }));
    }
  };

  useEffect(() => {
    if (ownerRef.current !== owner) return;
    owner.active = true;
    void reload();
    return () => { owner.active = false; };
  }, [owner]);

  const dirty = Object.keys(overrides).length > 0;
  const missingOverrides = Object.entries(overrides).filter(([id]) => !sources.some((source) => source.skill_source_id === id));

  const save = async () => {
    if (!isCurrent() || !canProjectWrite || busy || loading || !dirty) return;
    update((current) => ({ ...current, busy: true }));
    let confirmed = 0;
    try {
      for (const [id, override] of Object.entries(overrides)) {
        if (!isCurrent()) return;
        if (!sources.some((source) => source.skill_source_id === id)) throw new Error(`源「${override.name}」已不存在，请取消该项未保存更改`);
        const result = await api.setProjectSkillSourceEnabled(owner.projectId, id, override.enabled);
        if (!isCurrent()) return;
        if (result.skill_source_id !== id || result.project_enabled !== override.enabled) {
          throw new Error(`服务器未确认「${override.name}」的启停值`);
        }
        confirmed += 1;
        update((current) => {
          const next = { ...current.overrides };
          delete next[id];
          return { ...current, overrides: next, sources: current.sources.map((source) => source.skill_source_id === id ? result : source) };
        });
      }
      if (isCurrent()) flash("Skill 源配置已保存", "ok");
    } catch (error) {
      if (isCurrent()) flash(`保存未完成（已确认 ${confirmed} 项，其余更改仍未保存）：${errorText(error)}`, "error");
    } finally {
      if (isCurrent()) {
        await reload();
        if (isCurrent()) {
          update((current) => ({ ...current, busy: false }));
          if (confirmed > 0) onSaved?.();
        }
      }
    }
  };

  /** 项目上下文就地登记：复用平台同一套 URL 校验、默认隔离与审计。 */
  const addSource = async () => {
    if (!isCurrent() || !canManagePlatform || adding || busy) return;
    const name = newSource.name.trim();
    const repoUrl = newSource.repo_url.trim();
    if (!name || !repoUrl) {
      flash("名称与仓库地址必填", "error");
      return;
    }
    update((current) => ({ ...current, adding: true }));
    try {
      const result = await api.createSkillSource({ name, repo_url: repoUrl, branch: newSource.branch.trim() || "main" });
      if (!isCurrent()) return;
      setNewSource({ name: "", repo_url: "", branch: "main" });
      flash(result.existing
        ? `已复用「${result.name}」（${result.trust_status ?? "信任状态未知"}，平台${result.enabled === true ? "已启用" : result.enabled === false ? "未启用" : "启用状态未知"}）；未改变原有信任或任何项目启停设置。`
        : skillSourceRegisteredHint(result), "ok");
    } catch (error) {
      if (!isCurrent()) return;
      flash(`登记失败：${errorText(error)}（仅支持允许列表内的 https Git 地址）`, "error");
    } finally {
      if (isCurrent()) {
        await reload();
        if (isCurrent()) update((current) => ({ ...current, adding: false }));
      }
    }
  };

  return (
    <section className="ds-surface">
      <FeedbackNotice message={message} kind={kind} onDismiss={clear} />
      <FeedbackNotice message={loadFeedback.message} kind={loadFeedback.kind} onDismiss={loadFeedback.clear} />
      <div className="ds-surface-head">
        <h3 className="ds-surface-title">
          <span>Skill 源启用白名单</span>
          <HelpTip>
            平台定义项目可启用的 Skill 源范围；Hub 运行时从中按需选用，平台控制能力由 Scheduler 注入。官方源为预置选项，不影响登记其它合规仓库。
          </HelpTip>
        </h3>
        <span className="ds-pill">{configured ? "已配置" : "待初始化"}</span>
      </div>
      <div className="ds-surface-body">
        {permissionHint && (
          <div className="ds-inline-warn">{permissionHint}</div>
        )}
        {loading && <div role="status" className="ds-field-hint">刷新中…</div>}
        {sources.length === 0 ? (
          <div className="ds-empty-box">
            暂无 Skill 源，可在下方登记 HTTPS Git 仓库。
          </div>
        ) : (
          <div className="flex flex-col gap-2">
            {sources.map((source) => {
              const readiness = describeSkillSourceReadiness({
                source,
                projectEnabled: overrides[source.skill_source_id]?.enabled ?? source.project_enabled,
              });
              const on = overrides[source.skill_source_id]?.enabled ?? source.project_enabled;
              const pending = overrides[source.skill_source_id];
              return (
                <div
                  key={source.skill_source_id}
                  className={`ds-choice-card ${on ? "is-selected" : ""}`}
                >
                  <label className="flex cursor-pointer items-start gap-2.5">
                    <input
                      type="checkbox"
                      className="mt-1 accent-[var(--accent)]"
                      checked={on}
                      aria-label={`${source.name} 本项目启用`}
                      disabled={!canProjectWrite || busy || loading}
                      onChange={() => update((current) => {
                        const next = { ...current.overrides };
                        if (!on === source.project_enabled) delete next[source.skill_source_id];
                        else next[source.skill_source_id] = { enabled: !on, name: source.name };
                        return { ...current, overrides: next };
                      })}
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2 text-[13px] text-[var(--text)]">
                        <span className="font-medium">{source.name}</span>
                        {source.official && (
                          <span className="rounded-full border border-[var(--line-strong)] bg-[var(--surface-tint-strong)] px-2 py-px text-[10px] text-[var(--muted)]">
                            内置离线目录
                          </span>
                        )}
                        <span className={`rounded-full border px-2 py-px font-mono text-[10px] ${TONE_CLASS[readiness.tone]}`}>
                          {readiness.label}
                        </span>
                        <span className="font-mono text-[10px] text-[var(--muted)]" title={source.trust_status}>
                          {source.trust_status === "trusted"
                            ? "已信任"
                            : source.trust_status === "quarantined"
                              ? "待审核"
                              : source.trust_status === "disabled"
                                ? "已禁用"
                                : source.trust_status}
                        </span>
                        {pending && <span className="text-[11px] text-[var(--badge-warn)]">{pending.enabled ? "启用待保存" : "停用待保存"}</span>}
                      </div>
                      <div className="mt-0.5 truncate font-mono text-[11px] text-[var(--muted)]">
                        {source.repo_url}@{source.branch} · {source.module_count} 模块 ·{" "}
                        {source.synced_at ? `同步于 ${new Date(source.synced_at).toLocaleString()}` : "同步时间未知"}
                      </div>
                      {readiness.blockers.length > 0 && (
                        <ul className="mt-1 space-y-0.5 text-[11px] text-[var(--badge-warn)]">
                          {readiness.blockers.map((blocker) => (
                            <li key={blocker}>· {blocker}</li>
                          ))}
                        </ul>
                      )}
                      {readiness.nextStep && (
                        <div className="mt-1 font-mono text-[11px] text-[var(--muted)]">下一步：{readiness.nextStep}</div>
                      )}
                    </div>
                  </label>
                  <div className="mt-2 pl-6">
                    <SkillSourceCatalogActions
                      key={`${projectId}:${source.skill_source_id}`}
                      scopeKey={projectId}
                      source={{
                        id: source.skill_source_id,
                        name: source.name,
                        repo_url: source.repo_url,
                        branch: source.branch,
                        official: source.official,
                        official_catalog_version: source.official_catalog_version,
                        last_checked_at: source.last_checked_at,
                        last_sync_error: source.last_sync_error,
                        trust_status: source.trust_status,
                        enabled: source.source_enabled,
                        auto_update: source.auto_update,
                        effective_auto_update: source.effective_auto_update,
                        source_instance_id: source.source_instance_id,
                        revocation_epoch: source.revocation_epoch,
                        candidate_hash: source.candidate_hash,
                        candidate_json: source.candidate_json,
                      }}
                      disabled={!canManagePlatform || busy || adding || loading}
                      onChanged={reload}
                    />
                  </div>
                </div>
              );
            })}
          </div>
        )}

        <div className="flex flex-col gap-2.5 border-t border-[var(--line)] pt-4">
          <div className="ds-field-label">
            <span>添加 Skill 源</span>
            <HelpTip>
              仅支持允许列表内的 HTTPS Git 地址，不可内嵌凭据；新源默认待审核、未启用，同步候选并批准后生效。复用已有源不会改变原有信任或项目启停设置。
            </HelpTip>
          </div>
          <div className="skill-source-add-grid">
            <label className="ds-field">
              <span className="ds-field-label">名称</span>
              <input
                value={newSource.name}
                disabled={!canManagePlatform || adding || busy}
                onChange={(e) => setNewSource({ ...newSource, name: e.target.value })}
                className="theme-input-surface ds-input"
                placeholder="名称（如 team-agent-skills）"
              />
            </label>
            <label className="ds-field">
              <span className="ds-field-label">仓库地址</span>
              <input
                value={newSource.repo_url}
                disabled={!canManagePlatform || adding || busy}
                onChange={(e) => setNewSource({ ...newSource, repo_url: e.target.value })}
                className="theme-input-surface ds-input ds-input-mono"
                placeholder="https://github.com/example/team-agent-skills"
              />
            </label>
            <label className="ds-field">
              <span className="ds-field-label">分支</span>
              <input
                value={newSource.branch}
                disabled={!canManagePlatform || adding || busy}
                onChange={(e) => setNewSource({ ...newSource, branch: e.target.value })}
                className="theme-input-surface ds-input ds-input-mono"
                placeholder="分支 main"
              />
            </label>
            <button
              type="button"
              disabled={!canManagePlatform || adding || busy}
              onClick={() => void addSource()}
              className="ds-primary-btn skill-source-add-submit shrink-0"
            >
              <Plus size={13} weight="bold" />
              {adding ? "登记中…" : "登记"}
            </button>
          </div>
        </div>

        {missingOverrides.map(([id, override]) => (
          <div key={id} role="alert" className="ds-inline-warn">
            <span>
              源「{override.name}」已不存在；该项未保存更改不会转移到其它源。
              <button type="button" disabled={busy} className="ml-2 underline" onClick={() => update((current) => {
                const next = { ...current.overrides };
                delete next[id];
                return { ...current, overrides: next };
              })}>取消该项更改</button>
            </span>
          </div>
        ))}
      </div>
      <div className="ds-surface-footer">
        <span className="ds-surface-meta">
          {configured ? "已按项目白名单生效" : "尚未自定义，沿用默认范围"}
        </span>
        <div className="flex items-center gap-3">
          <button type="button" disabled={busy || !dirty} onClick={() => update((current) => ({ ...current, overrides: {} }))}
            className="ds-field-link text-[var(--muted)]">取消未保存更改</button>
          <button
            type="button"
            disabled={busy || loading || adding || !dirty || !canProjectWrite || missingOverrides.length > 0}
            onClick={() => void save()}
            className="ds-primary-btn"
          >
            <FloppyDisk size={14} />
            {busy ? "保存中…" : "保存"}
          </button>
        </div>
      </div>
    </section>
  );
}
