import { useState } from "react";
import { useAuth } from "./auth";
import { api } from "./api";
import { FeedbackNotice } from "./FeedbackNotice";
import { useOperationFeedback } from "./use-operation-feedback";

const inputCls =
  "w-full rounded-md border border-ink-700 bg-ink-850 px-3 py-2 font-mono text-[13px] text-zinc-200 outline-none focus:border-acc-500";
const labelCls = "mb-1.5 block font-mono text-[11px] uppercase tracking-[0.14em] text-zinc-500";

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
    return <div className="text-[13px] text-zinc-500">当前为 API Token 或免登录模式，没有可修改的人类账号。</div>;
  }

  const roleLabel = user.role === "admin" ? "管理员" : user.role;
  const showDisplayName = Boolean(user.display_name && user.display_name.trim() && user.display_name.trim() !== user.username);

  return (
    <div className="flex w-full flex-col gap-5">
      <section className="rounded-[18px] bg-white/[.022] p-4 ring-1 ring-white/[.06]">
        <div className="text-[12px] font-medium text-acc-400">当前账号</div>
        <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1">
          <span className="font-mono text-[16px] font-medium text-zinc-100">{user.username}</span>
          {showDisplayName && <span className="text-[13px] text-zinc-500">{user.display_name}</span>}
          <span className="rounded-full bg-white/[.05] px-2.5 py-0.5 text-[11px] text-zinc-400 ring-1 ring-[var(--line)]">{roleLabel}</span>
        </div>
      </section>

      <FeedbackNotice message={message} kind={kind} onDismiss={clear} />

      <section className="rounded-[18px] bg-white/[.022] p-4 ring-1 ring-white/[.06]">
        <div className="mb-3 font-mono text-[12px] uppercase tracking-[0.14em] text-zinc-500">修改登录名</div>
        <div className="grid gap-3 sm:grid-cols-2">
          <label>
            <span className={labelCls}>新登录名</span>
            <input
              value={usernameForm.next}
              onChange={(e) => setUsernameForm({ ...usernameForm, next: e.target.value })}
              autoComplete="username"
              className={inputCls}
              placeholder="2–64 位小写字母、数字、. _ -"
            />
          </label>
          <label>
            <span className={labelCls}>当前密码</span>
            <input
              type="password"
              value={usernameForm.current}
              onChange={(e) => setUsernameForm({ ...usernameForm, current: e.target.value })}
              autoComplete="current-password"
              className={inputCls}
            />
          </label>
        </div>
        <button
          type="button"
          disabled={busy !== null || !usernameForm.next || !usernameForm.current}
          onClick={() => void changeUsername()}
          className="mt-3 rounded-md bg-acc-500 px-3 py-1.5 text-[13px] font-medium text-ink-950 disabled:opacity-50"
        >
          {busy === "username" ? "保存中…" : "保存登录名"}
        </button>
      </section>

      <section className="rounded-[18px] bg-white/[.022] p-4 ring-1 ring-white/[.06]">
        <div className="mb-3 font-mono text-[12px] uppercase tracking-[0.14em] text-zinc-500">修改密码</div>
        <div className="grid gap-3 sm:grid-cols-3">
          <label>
            <span className={labelCls}>当前密码</span>
            <input
              type="password"
              value={passwordForm.current}
              onChange={(e) => setPasswordForm({ ...passwordForm, current: e.target.value })}
              autoComplete="current-password"
              className={inputCls}
            />
          </label>
          <label>
            <span className={labelCls}>新密码</span>
            <input
              type="password"
              value={passwordForm.next}
              onChange={(e) => setPasswordForm({ ...passwordForm, next: e.target.value })}
              autoComplete="new-password"
              className={inputCls}
              minLength={8}
            />
          </label>
          <label>
            <span className={labelCls}>确认新密码</span>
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
        <button
          type="button"
          disabled={busy !== null || !passwordForm.current || passwordForm.next.length < 8 || !passwordForm.confirm}
          onClick={() => void changePassword()}
          className="mt-3 rounded-md bg-acc-500 px-3 py-1.5 text-[13px] font-medium text-ink-950 disabled:opacity-50"
        >
          {busy === "password" ? "保存中…" : "保存密码"}
        </button>
      </section>
    </div>
  );
}
