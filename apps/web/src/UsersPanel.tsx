import { useCallback, useEffect, useRef, useState } from "react";
import { Eye, EyeSlash } from "@phosphor-icons/react";
import { api, type PublicUser } from "./api";
import { SearchableSelect } from "./SearchableSelect";
import { FeedbackNotice } from "./FeedbackNotice";
import { useOperationFeedback } from "./use-operation-feedback";

const inputCls = "theme-input-surface ds-input";

export function UsersPanel() {
  const [users, setUsers] = useState<PublicUser[]>([]);
  const { message, kind, flash, clear } = useOperationFeedback();
  const { message: loadError, kind: loadKind, flash: flashLoadError, clear: clearLoadError } = useOperationFeedback();
  const loadRequestId = useRef(0);
  const [form, setForm] = useState({
    username: "",
    password: "",
    display_name: "",
    role: "operator" as "admin" | "operator" | "viewer",
  });
  const [busy, setBusy] = useState(false);
  const [showCreatePassword, setShowCreatePassword] = useState(false);

  const reload = useCallback(() => {
    const requestId = ++loadRequestId.current;
    api
      .listUsers()
      .then((rows) => {
        if (requestId !== loadRequestId.current) return;
        setUsers(rows);
        clearLoadError();
      })
      .catch((e) => {
        if (requestId === loadRequestId.current) flashLoadError(`用户列表加载失败：${e instanceof Error ? e.message : String(e)}`, "error");
      });
  }, [clearLoadError, flashLoadError]);

  useEffect(() => {
    reload();
    return () => { loadRequestId.current += 1; };
  }, [reload]);

  const create = async () => {
    setBusy(true);
    try {
      await api.createUser(form);
      setForm({ username: "", password: "", display_name: "", role: "operator" });
      flash("用户已创建");
      reload();
    } catch (e) {
      const detail = e instanceof Error ? e.message : String(e);
      flash(detail, "error");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="ds-settings-wide">
      <FeedbackNotice message={message} kind={kind} onDismiss={clear} />
      <FeedbackNotice message={loadError} kind={loadKind} onDismiss={clearLoadError} action={{ label: "重试", onClick: reload }} />

      <div className="ds-settings-two-col">
      <section className="ds-surface">
        <div className="ds-surface-head">
          <h3 className="ds-surface-title">用户列表</h3>
          <span className="ds-pill">{users.length} 人</span>
        </div>
        {users.length === 0 ? (
          <div className="ds-surface-body">
            <p className="ds-field-hint">暂无用户</p>
          </div>
        ) : (
          <div>
            {users.map((u) => (
              <div
                key={u.id}
                className="ds-surface-section py-3.5"
              >
                <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                  <span className="font-mono text-[13px] font-medium text-[var(--text)]">{u.username}</span>
                  {u.display_name && <span className="text-[13px] text-[var(--muted)]">{u.display_name}</span>}
                  <span className="ds-pill font-mono">{u.role}</span>
                  <span
                    className={`font-mono text-[11px] font-medium ${
                      u.status === "active" ? "text-[var(--badge-done)]" : "text-[var(--muted)]"
                    }`}
                  >
                    {u.status === "active" ? "正常" : "已禁用"}
                  </span>
                  <div className="ml-auto flex items-center gap-3">
                    {u.status === "active" ? (
                      <button
                        type="button"
                        className="text-[12px] text-[var(--muted)] transition-colors hover:text-[var(--text)]"
                        onClick={async () => {
                          try {
                            await api.updateUser(u.id, { status: "disabled" });
                            flash("用户已禁用");
                            reload();
                          } catch (e) {
                            flash(e instanceof Error ? e.message : String(e), "error");
                          }
                        }}
                      >
                        禁用
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="text-[12px] text-[var(--accent)] transition-colors hover:underline"
                        onClick={async () => {
                          try {
                            await api.updateUser(u.id, { status: "active" });
                            flash("用户已启用");
                            reload();
                          } catch (e) {
                            flash(e instanceof Error ? e.message : String(e), "error");
                          }
                        }}
                      >
                        启用
                      </button>
                    )}
                    <button
                      type="button"
                      className="text-[12px] text-[var(--muted)] transition-colors hover:text-[var(--text)]"
                      onClick={async () => {
                        const pw = window.prompt(`重置 ${u.username} 的密码（至少 8 位）`);
                        if (!pw) return;
                        try {
                          await api.resetUserPassword(u.id, pw);
                          flash("密码已重置，旧会话已失效");
                        } catch (e) {
                          const detail = e instanceof Error ? e.message : String(e);
                          flash(detail, "error");
                        }
                      }}
                    >
                      重置密码
                    </button>
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      <section className="ds-surface">
        <div className="ds-surface-head">
          <h3 className="ds-surface-title">新建用户</h3>
        </div>
        <div className="ds-surface-body">
          <div className="ds-grid-2">
            <label className="ds-field">
              <span className="ds-field-label">用户名</span>
              <input
                placeholder="例如 sec-ops"
                value={form.username}
                onChange={(e) => setForm({ ...form, username: e.target.value })}
                className={`${inputCls} ds-input-mono`}
              />
            </label>
            <label className="ds-field">
              <span className="ds-field-label">显示名</span>
              <input
                placeholder="可选"
                value={form.display_name}
                onChange={(e) => setForm({ ...form, display_name: e.target.value })}
                className={inputCls}
              />
            </label>
            <label className="ds-field">
              <span className="ds-field-label">初始密码</span>
              <div className="relative">
                <input
                  type={showCreatePassword ? "text" : "password"}
                  placeholder="至少 8 位"
                  value={form.password}
                  onChange={(e) => setForm({ ...form, password: e.target.value })}
                  className={`${inputCls} ds-input-mono pr-10`}
                />
                <button
                  type="button"
                  onClick={() => setShowCreatePassword((v) => !v)}
                  className="absolute right-2 top-1/2 -translate-y-1/2 rounded-md p-1.5 text-[var(--muted)] hover:text-[var(--text)]"
                  aria-label={showCreatePassword ? "隐藏密码" : "显示密码"}
                  title={showCreatePassword ? "隐藏密码" : "显示密码"}
                >
                  {showCreatePassword ? <EyeSlash size={15} /> : <Eye size={15} />}
                </button>
              </div>
            </label>
            <div className="ds-field">
              <span className="ds-field-label">角色</span>
              <SearchableSelect
                value={form.role}
                onChange={(role) => setForm({ ...form, role: role as typeof form.role })}
                options={[
                  { value: "admin", label: "admin · 全部权限" },
                  { value: "operator", label: "operator · 日常运维" },
                  { value: "viewer", label: "viewer · 只读" },
                ]}
                placeholder="选择角色…"
                ariaLabel="用户角色"
                clearable={false}
                className="block w-full [&>button]:min-h-[40px] [&>button]:w-full"
              />
            </div>
          </div>
        </div>
        <div className="ds-surface-footer">
          <span className="ds-surface-meta">初始密码至少 8 位</span>
          <button
            type="button"
            disabled={busy || !form.username || form.password.length < 8}
            onClick={create}
            className="ds-primary-btn"
          >
            创建用户
          </button>
        </div>
      </section>
      </div>
    </div>
  );
}
