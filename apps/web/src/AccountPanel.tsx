import { useState } from "react";
import { useAuth } from "./auth";
import { api } from "./api";
import { FeedbackNotice } from "./FeedbackNotice";
import { useOperationFeedback } from "./use-operation-feedback";

const inputCls = "theme-input-surface ds-input ds-input-mono";

/** Self-service account changes. API tokens and other users are managed separately. */
export function AccountPanel() {
  const { user, setToken, refresh } = useAuth();
  const [passwordForm, setPasswordForm] = useState({ current: "", next: "", confirm: "" });
  const [usernameForm, setUsernameForm] = useState({ current: "", next: user?.username ?? "" });
  const [busy, setBusy] = useState<"password" | "username" | null>(null);
  const { message, kind, flash, clear } = useOperationFeedback(user?.id);

  const applySession = async (token: string) => {
    setToken(token);
    await refresh();
  };

  const changePassword = async () => {
    if (passwordForm.next !== passwordForm.confirm) {
      flash("两次输入的新密码不一致", "error");
      return;
    }
    setBusy("password");
    clear();
    try {
      const result = await api.changePassword({
        current_password: passwordForm.current,
        new_password: passwordForm.next,
      });
      await applySession(result.token);
      setPasswordForm({ current: "", next: "", confirm: "" });
      flash("密码已修改，旧会话已失效");
    } catch (e) {
      const detail = e instanceof Error ? e.message : String(e);
      flash(detail, "error");
    } finally {
      setBusy(null);
    }
  };

  const changeUsername = async () => {
    setBusy("username");
    clear();
    try {
      const result = await api.changeUsername({
        current_password: usernameForm.current,
        new_username: usernameForm.next,
      });
      await applySession(result.token);
      setUsernameForm({ current: "", next: result.user.username });
      flash("登录名已修改，旧会话已失效");
    } catch (e) {
      const detail = e instanceof Error ? e.message : String(e);
      flash(detail, "error");
    } finally {
      setBusy(null);
    }
  };

  if (!user) {
    return (
      <div className="ds-settings-wide">
        <div className="ds-empty-box">当前为 API Token 或免登录模式，没有可修改的人类账号。</div>
      </div>
    );
  }

  const roleLabel = user.role === "admin" ? "管理员" : user.role;
  const showDisplayName = Boolean(user.display_name && user.display_name.trim() && user.display_name.trim() !== user.username);

  return (
    <div className="ds-settings-wide">
      <section className="ds-surface">
        <div className="ds-surface-head">
          <h3 className="ds-surface-title">当前账号</h3>
          <span className="ds-pill">{roleLabel}</span>
        </div>
        <div className="ds-surface-body">
          <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
            <span className="font-mono text-[16px] font-medium text-[var(--text)]">{user.username}</span>
            {showDisplayName && <span className="text-[13px] text-[var(--muted)]">{user.display_name}</span>}
          </div>
        </div>
      </section>

      <FeedbackNotice message={message} kind={kind} onDismiss={clear} />

      <div className="ds-settings-equal-grid">
      <section className="ds-surface">
        <div className="ds-surface-head">
          <h3 className="ds-surface-title">修改登录名</h3>
        </div>
        <div className="ds-surface-body">
          <div className="ds-grid-2">
            <label className="ds-field">
              <span className="ds-field-label">新登录名</span>
              <input
                value={usernameForm.next}
                onChange={(e) => setUsernameForm({ ...usernameForm, next: e.target.value })}
                autoComplete="username"
                className={inputCls}
                placeholder="2–64 位小写字母、数字、. _ -"
              />
            </label>
            <label className="ds-field">
              <span className="ds-field-label">当前密码</span>
              <input
                type="password"
                value={usernameForm.current}
                onChange={(e) => setUsernameForm({ ...usernameForm, current: e.target.value })}
                autoComplete="current-password"
                className={inputCls}
              />
            </label>
          </div>
        </div>
        <div className="ds-surface-footer">
          <span className="ds-surface-meta">保存后旧会话失效</span>
          <button
            type="button"
            disabled={busy !== null || !usernameForm.next || !usernameForm.current}
            onClick={() => void changeUsername()}
            className="ds-primary-btn"
          >
            {busy === "username" ? "保存中…" : "保存登录名"}
          </button>
        </div>
      </section>

      <section className="ds-surface">
        <div className="ds-surface-head">
          <h3 className="ds-surface-title">修改密码</h3>
        </div>
        <div className="ds-surface-body">
          <div className="ds-grid-3">
            <label className="ds-field">
              <span className="ds-field-label">当前密码</span>
              <input
                type="password"
                value={passwordForm.current}
                onChange={(e) => setPasswordForm({ ...passwordForm, current: e.target.value })}
                autoComplete="current-password"
                className={inputCls}
              />
            </label>
            <label className="ds-field">
              <span className="ds-field-label">新密码</span>
              <input
                type="password"
                value={passwordForm.next}
                onChange={(e) => setPasswordForm({ ...passwordForm, next: e.target.value })}
                autoComplete="new-password"
                className={inputCls}
                placeholder="至少 8 位"
                minLength={8}
              />
            </label>
            <label className="ds-field">
              <span className="ds-field-label">确认新密码</span>
              <input
                type="password"
                value={passwordForm.confirm}
                onChange={(e) => setPasswordForm({ ...passwordForm, confirm: e.target.value })}
                autoComplete="new-password"
                className={inputCls}
                minLength={8}
              />
            </label>
          </div>
        </div>
        <div className="ds-surface-footer">
          <span className="ds-surface-meta">至少 8 位 · 保存后旧会话失效</span>
          <button
            type="button"
            disabled={busy !== null || !passwordForm.current || passwordForm.next.length < 8 || !passwordForm.confirm}
            onClick={() => void changePassword()}
            className="ds-primary-btn"
          >
            {busy === "password" ? "保存中…" : "保存密码"}
          </button>
        </div>
      </section>
      </div>
    </div>
  );
}
