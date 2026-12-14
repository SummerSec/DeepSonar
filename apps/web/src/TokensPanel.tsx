import { Ban, Key, RotateCw, Trash } from "kubai-icons-react";
import { useEffect, useRef, useState } from "react";
import {
  api,
  getApiAccessToken,
  getSessionToken,
  maskTokenForDisplay,
  setApiAccessToken,
  type ApiToken,
  type ApiTokenCreated,
  type Project,
} from "./api";
import { useAuth } from "./auth";
import { useConfirmDialog } from "./components/ConfirmDialog";
import { SecretRevealRow } from "./components/interactions/SecretRevealRow";
import { SearchableSelect } from "./SearchableSelect";
import { HelpTip } from "./ui";

/**
 * 平台 API Token 管理（§6.4）：与 Provider Credential（LLM/Git 密钥）严格分离。
 * 明文只在创建/轮换响应里出现一次；列表永远只有前缀。
 * 本机鉴权：用户会话与 API Token 分存；会话优先，默认遮罩不整段明文。
 */

const SCOPE_GROUPS: { label: string; scopes: string[] }[] = [
  { label: "项目", scopes: ["projects:read", "projects:write"] },
  { label: "任务", scopes: ["tasks:read", "tasks:write", "jobs:control"] },
  { label: "发现", scopes: ["findings:read"] },
  { label: "Agent/配置", scopes: ["skills:read", "skills:write", "agents:read", "agents:write"] },
  { label: "管理", scopes: ["tokens:manage", "admin"] },
];

const DEFAULT_SCOPES = [
  "projects:read",
  "projects:write",
  "tasks:read",
  "tasks:write",
  "jobs:control",
  "findings:read",
  "skills:read",
];

const ACTOR_LABEL: Record<string, string> = {
  user: "用户会话",
  api_token: "API Token",
  bootstrap_admin: "引导管理员",
  internal: "本地开发（鉴权关闭）",
};

const inputCls = "theme-input-surface ds-input";

export function TokensPanel() {
  const { me, logout, refresh } = useAuth();
  const confirm = useConfirmDialog();
  const [tokens, setTokens] = useState<ApiToken[]>([]);
  const [projects, setProjects] = useState<Project[]>([]);
  const [error, setError] = useState("");
  const [sessionToken, setSessionTokenState] = useState(getSessionToken());
  const [apiTokenDraft, setApiTokenDraft] = useState(getApiAccessToken());
  const [apiSavedHint, setApiSavedHint] = useState<string | null>(null);

  // 创建表单
  const [name, setName] = useState("");
  const [scopes, setScopes] = useState<string[]>(DEFAULT_SCOPES);
  const [projectId, setProjectId] = useState<string>("");
  const [expireDays, setExpireDays] = useState("");
  const createdSeqRef = useRef(0);
  const [created, setCreated] = useState<{ seq: number; value: ApiTokenCreated } | null>(null);
  const [busy, setBusy] = useState(false);

  const presentCreatedToken = (next: ApiTokenCreated) => {
    createdSeqRef.current += 1;
    setCreated({ seq: createdSeqRef.current, value: next });
  };

  const load = () => {
    api.tokens().then(setTokens).catch((e) => setError(String(e)));
    api.projects().then(setProjects).catch(() => {});
    setSessionTokenState(getSessionToken());
    setApiTokenDraft(getApiAccessToken());
  };
  useEffect(load, []);

  const toggleScope = (s: string) =>
    setScopes((cur) => (cur.includes(s) ? cur.filter((x) => x !== s) : [...cur, s]));

  const create = async () => {
    setBusy(true);
    setError("");
    try {
      const t = await api.createToken({
        name: name.trim(),
        scopes,
        project_id: projectId || null,
        ...(expireDays ? { expires_in_days: Number(expireDays) } : {}),
      });
      presentCreatedToken(t);
      setName("");
      load();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  const act = async (fn: () => Promise<unknown>) => {
    setError("");
    try {
      const r = (await fn()) as ApiTokenCreated;
      if (r?.token) {
        presentCreatedToken(r); // rotate 返回新明文
      }
      load();
    } catch (e) {
      setError(String(e));
    }
  };

  const saveApiToken = async () => {
    setError("");
    setApiSavedHint(null);
    setApiAccessToken(apiTokenDraft.trim());
    setApiTokenDraft(getApiAccessToken());
    try {
      await refresh();
      load();
      setApiSavedHint(apiTokenDraft.trim() ? "已保存本机 API Token" : "已清除本机 API Token");
      setTimeout(() => setApiSavedHint(null), 2800);
    } catch (e) {
      setError(String(e));
    }
  };

  const clearApiToken = async () => {
    setApiTokenDraft("");
    setApiAccessToken("");
    setError("");
    try {
      await refresh();
      load();
      setApiSavedHint("已清除本机 API Token");
      setTimeout(() => setApiSavedHint(null), 2800);
    } catch (e) {
      setError(String(e));
    }
  };

  const projectName = (id: string | null) =>
    id ? (projects.find((p) => p.id === id)?.name ?? id.slice(0, 8)) : "全部项目";

  const actorType = me?.actor?.type ?? null;
  const actorLabel = actorType ? (ACTOR_LABEL[actorType] ?? actorType) : "未认证";
  const activeSource = sessionToken ? "session" : apiTokenDraft ? "api" : "none";

  return (
    <div className="ds-settings-two-col">
      <div className="ds-stack min-w-0">
      {/* 本机鉴权材料：会话与 API Token 分存，默认遮罩 */}
      <section className="ds-surface">
        <div className="ds-surface-head">
          <h3 className="ds-surface-title">
            <Key size={15} trigger="none" />
            本机鉴权
            <HelpTip>
              用户会话与平台 API Token 分开存放。请求时优先使用会话；secret 默认遮罩展示。
            </HelpTip>
          </h3>
          <span className="ds-pill">
            {activeSource === "session" ? "生效：会话" : activeSource === "api" ? "生效：API Token" : "无本地令牌"}
          </span>
        </div>

        <div className="ds-surface-section">
          <div className="flex flex-wrap items-center gap-2">
            <span className="ds-field-label">当前身份</span>
            <span className="ds-pill">{actorLabel}</span>
            {me?.user && (
              <span className="text-[13px] text-[var(--muted)]">
                {me.user.display_name || me.user.username}
                {me.user.role ? ` · ${me.user.role}` : ""}
              </span>
            )}
            {!me?.user && me?.actor?.name && (
              <span className="font-mono text-[13px] text-[var(--muted)]">{me.actor.name}</span>
            )}
          </div>

          {sessionToken ? (
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <code className="theme-input-surface min-w-0 flex-1 break-all rounded-[10px] border border-[var(--line-strong)] px-3 py-2 font-mono text-[12px] text-[var(--text)]">
                {maskTokenForDisplay(sessionToken)}
              </code>
              <button
                type="button"
                onClick={() => void logout()}
                className="secondary-button"
              >
                退出登录
              </button>
            </div>
          ) : (
            <p className="ds-field-hint mt-2">当前没有用户会话，账号登录后会显示在此处。</p>
          )}
        </div>

        <div className="ds-surface-section">
          <div className="ds-field">
            <span className="ds-field-label">
              本机 API Token（可选）
              <HelpTip>服务账号或自动化使用。有会话时不覆盖会话，仅在无会话时生效。</HelpTip>
            </span>
            <div className="flex flex-wrap items-center gap-2">
              <input
                type="password"
                value={apiTokenDraft}
                onChange={(e) => setApiTokenDraft(e.target.value)}
                placeholder="deepsonar_dev_xxxxxxxx_…（粘贴平台 API Token）"
                autoComplete="off"
                spellCheck={false}
                className={`${inputCls} ds-input-mono flex-1`}
              />
              <button
                type="button"
                onClick={() => void saveApiToken()}
                className="secondary-button"
              >
                保存
              </button>
              {getApiAccessToken() && (
                <button
                  type="button"
                  onClick={() => void clearApiToken()}
                  className="secondary-button"
                >
                  清除
                </button>
              )}
            </div>
            {apiSavedHint && <p className="ds-field-hint text-[var(--accent)]">{apiSavedHint}</p>}
          </div>
        </div>
      </section>

      {/* 创建 */}
      <section className="ds-surface">
        <div className="ds-surface-head">
          <h3 className="ds-surface-title">创建 Token</h3>
          <span className="ds-surface-meta">明文仅显示一次</span>
        </div>
        <div className="ds-surface-body">
          <div className="ds-grid-3">
            <label className="ds-field">
              <span className="ds-field-label">名称</span>
              <input
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="如 ci-automation"
                className={inputCls}
              />
            </label>
            <div className="ds-field">
              <span className="ds-field-label">项目作用域</span>
              <SearchableSelect
                value={projectId}
                onChange={setProjectId}
                options={projects.map((project) => ({ value: project.id, label: project.name }))}
                placeholder="全部项目（不限定）"
                ariaLabel="Token 项目作用域"
                className="block w-full [&>button]:min-h-[40px] [&>button]:w-full"
              />
            </div>
            <label className="ds-field">
              <span className="ds-field-label">有效天数</span>
              <input
                value={expireDays}
                onChange={(e) => setExpireDays(e.target.value.replace(/\D/g, ""))}
                placeholder="留空永久"
                className={`${inputCls} ds-input-mono`}
              />
            </label>
          </div>

          <div className="ds-field">
            <span className="ds-field-label">权限范围（Scopes）</span>
            <div className="flex flex-col gap-2">
              {SCOPE_GROUPS.map((g) => (
                <div key={g.label} className="flex flex-wrap items-center gap-x-4 gap-y-1.5">
                  <span className="w-20 shrink-0 text-[12px] text-[var(--muted)]">{g.label}</span>
                  {g.scopes.map((s) => (
                    <label key={s} className="ds-check-label text-[12px]">
                      <input
                        type="checkbox"
                        checked={scopes.includes(s)}
                        onChange={() => toggleScope(s)}
                      />
                      <span className="font-mono">{s}</span>
                    </label>
                  ))}
                </div>
              ))}
            </div>
          </div>
        </div>
        <div className="ds-surface-footer">
          <span className="ds-surface-meta">已选 {scopes.length} 项权限</span>
          <button
            onClick={create}
            disabled={busy || !name.trim() || scopes.length === 0}
            className="ds-primary-btn"
          >
            创建
          </button>
        </div>
      </section>
      </div>

      <div className="ds-stack min-w-0">
      {/* 创建/轮换结果：明文仅此一次，超时自动回遮，复制后即刻反馈 */}
      {created && (
        <section className="ds-surface border-[var(--accent)]">
          <div className="ds-surface-head">
            <h3 className="ds-surface-title text-[var(--accent)]">
              {created.value.rotated_from ? "已轮换，新 Token" : "创建成功，Token 仅此一次可见"}
            </h3>
            <button
              type="button"
              onClick={() => setCreated(null)}
              className="ds-field-link"
            >
              我已保存，关闭
            </button>
          </div>
          <div className="ds-surface-body">
            <SecretRevealRow
              key={`created-token-${created.seq}`}
              resetKey={created.seq}
              value={created.value.token}
              maskedValue={maskTokenForDisplay(created.value.token)}
              defaultRevealed
              autoRemaskSec={30}
              copyAriaLabel="复制新生成的 API Token"
            />
          </div>
        </section>
      )}

      {error && <div role="alert" className="ds-inline-alert">{error}</div>}

      {/* 列表 */}
      <section className="ds-surface">
        <div className="ds-surface-head">
          <h3 className="ds-surface-title">已有 Token</h3>
          <span className="ds-pill">{tokens.length} 个</span>
        </div>
        {tokens.length === 0 ? (
          <div className="ds-surface-body">
            <p className="ds-field-hint">暂无 Token</p>
          </div>
        ) : (
          <div>
            {tokens.map((t) => {
              const revoked = Boolean(t.revoked_at);
              return (
                <div
                  key={t.id}
                  className={`ds-surface-section py-3.5 ${revoked ? "opacity-55" : ""}`}
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-[13px] font-medium text-[var(--text)]">{t.name}</span>
                    <code className="font-mono text-[12px] text-[var(--muted)]">deepsonar_*_{t.token_prefix}_…</code>
                    {revoked && <span className="ds-pill text-[var(--badge-failed)]">已吊销</span>}
                    <span className="ml-auto flex items-center gap-1">
                      {!revoked ? (
                        <>
                          <button
                            type="button"
                            onClick={async () => {
                              const ok = await confirm({
                                title: `轮换 Token「${t.name}」`,
                                description: "旧 Token 会立即失效，所有使用该凭据的客户端必须改用新 Token。",
                                confirmLabel: "轮换 Token",
                                tone: "danger",
                                requireTwoStep: true,
                                twoStepHint: "旧 Token 吊销后不可恢复。先解锁再轮换。",
                              });
                              if (ok) await act(() => api.rotateToken(t.id));
                            }}
                            title="轮换（旧 token 立即吊销）"
                            className="rounded-md p-1.5 text-[var(--muted)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--accent)]"
                          >
                            <RotateCw size={15} trigger="auto" />
                          </button>
                          <button
                            type="button"
                            onClick={async () => {
                              const ok = await confirm({
                                title: `吊销 Token「${t.name}」`,
                                description: "吊销后该 Token 立即失效，使用该 Token 的 API 调用会被拒绝。",
                                confirmLabel: "吊销 Token",
                                tone: "danger",
                                requireTwoStep: true,
                                twoStepHint: "吊销操作不可撤销。先解锁再执行。",
                              });
                              if (ok) await act(() => api.revokeToken(t.id));
                            }}
                            title="吊销"
                            className="rounded-md p-1.5 text-[var(--muted)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--badge-failed)]"
                          >
                            <Trash size={15} trigger="auto" />
                          </button>
                        </>
                      ) : (
                        <Ban size={15} trigger="none" className="text-[var(--muted)]" />
                      )}
                    </span>
                  </div>
                  <div className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 font-mono text-[11px] text-[var(--muted)]">
                    <span>{projectName(t.project_id)}</span>
                    <span>{t.scopes.length} scopes</span>
                    {t.expires_at && <span>到期 {new Date(t.expires_at).toLocaleDateString()}</span>}
                    {t.last_used_at && <span>最近用 {new Date(t.last_used_at).toLocaleString()}</span>}
                    <span>创建 {new Date(t.created_at).toLocaleDateString()}</span>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>
      </div>
    </div>
  );
}
