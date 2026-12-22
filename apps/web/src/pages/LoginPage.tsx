import { useEffect, useState } from "react";
import { Eye, EyeSlash } from "@phosphor-icons/react";
import { Navigate, useLocation, useNavigate } from "react-router-dom";
import { DeepSonarMark } from "../components/DeepSonarMark";
import { useAuth } from "../auth";
import { getLocalToken, normalizeReturnPath } from "../auth-session";
import { isExplicitAuthDisabled } from "../auth-status";
import { authFormErrorMessage } from "../login-error";

function SecretField({
  label,
  value,
  onChange,
  autoComplete,
  required,
  minLength,
  placeholder,
  hint,
  monoClass = "ds-input-mono",
  revealLabel = "显示密码",
  hideLabel = "隐藏密码",
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  autoComplete?: string;
  required?: boolean;
  minLength?: number;
  placeholder?: string;
  hint?: string;
  monoClass?: string;
  revealLabel?: string;
  hideLabel?: string;
}) {
  const [revealed, setRevealed] = useState(false);
  return (
    <label className="ds-field">
      <span className="ds-field-label">{label}</span>
      <div className="relative">
        <input
          type={revealed ? "text" : "password"}
          autoComplete={autoComplete}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder={placeholder}
          spellCheck={false}
          className={`theme-input-surface ds-input pr-10 ${monoClass}`}
          required={required}
          minLength={minLength}
        />
        <button
          type="button"
          onClick={() => setRevealed((v) => !v)}
          className="absolute right-2 top-1/2 -translate-y-1/2 rounded-md p-1.5 text-[var(--muted)] hover:text-[var(--text)]"
          aria-label={revealed ? hideLabel : revealLabel}
          title={revealed ? hideLabel : revealLabel}
        >
          {revealed ? <EyeSlash size={16} /> : <Eye size={16} />}
        </button>
      </div>
      {hint && <span className="ds-field-hint">{hint}</span>}
    </label>
  );
}

export function LoginPage() {
  const { loading, status, statusError, me, login, bootstrap, setToken, refresh } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const from = normalizeReturnPath((location.state as { from?: string } | null)?.from);

  const [mode, setMode] = useState<"login" | "bootstrap" | "token">("login");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [tokenInput, setTokenInput] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const alertMessage = error ?? (mode === "token" && statusError ? authFormErrorMessage(statusError) : null);

  useEffect(() => {
    if (status?.bootstrap_available) setMode("bootstrap");
  }, [status?.bootstrap_available]);

  if (loading) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-[var(--bg)] text-[var(--muted)]">
        加载中…
      </div>
    );
  }

  // 仅明确关闭鉴权时无需登录；status 未就绪或失败不按开发模式放行
  if (isExplicitAuthDisabled(status)) {
    return <Navigate to="/" replace />;
  }

  if (me?.authenticated) {
    return <Navigate to={from} replace />;
  }

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      if (mode === "token") {
        setToken(tokenInput.trim());
        await refresh();
        if (!getLocalToken()) {
          setError("Token 无效或已失效，请检查后重试");
        }
        return;
      } else if (mode === "bootstrap") {
        await bootstrap(username, password, displayName || undefined);
      } else {
        await login(username, password);
      }
      navigate(from, { replace: true });
    } catch (err) {
      setError(authFormErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex min-h-screen items-center justify-center bg-[var(--bg)] px-4">
      <div className="ds-surface w-full max-w-md p-7 sm:p-8">
        <div className="mb-6 flex items-center gap-3">
          <div className="brand-mark">
            <DeepSonarMark />
          </div>
          <div>
            <div className="text-[17px] font-semibold text-[var(--text)]">DeepSonar</div>
            <div className="text-[12px] text-[var(--muted)]">
              {status?.bootstrap_available ? "初始化首位管理员" : "登录控制台"}
            </div>
          </div>
        </div>

        {status?.bootstrap_available && (
          <p className="ds-field-hint mb-4">
            尚无用户，创建首位管理员账号后即可登录控制台。
          </p>
        )}
        <div className="ds-segmented is-block mb-5" role="tablist" aria-label="登录方式">
          {(status?.bootstrap_available
            ? (["bootstrap", "token"] as const)
            : (["login", "token"] as const)
          ).map((m) => (
            <button
              key={m}
              type="button"
              role="tab"
              aria-selected={mode === m}
              onClick={() => setMode(m)}
              className="ds-segmented-btn"
            >
              {m === "login" ? "账号登录" : m === "bootstrap" ? "创建管理员" : "API Token"}
            </button>
          ))}
        </div>

        <form onSubmit={submit} className="flex flex-col gap-4">
          {mode !== "token" ? (
            <>
              <label className="ds-field">
                <span className="ds-field-label">用户名</span>
                <input
                  autoComplete="username"
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  className="theme-input-surface ds-input ds-input-mono"
                  required
                />
              </label>
              {mode === "bootstrap" && (
                <label className="ds-field">
                  <span className="ds-field-label">显示名（可选）</span>
                  <input
                    value={displayName}
                    onChange={(e) => setDisplayName(e.target.value)}
                    className="theme-input-surface ds-input"
                  />
                </label>
              )}
              <SecretField
                label="密码"
                value={password}
                onChange={setPassword}
                autoComplete={mode === "bootstrap" ? "new-password" : "current-password"}
                required
                minLength={mode === "bootstrap" ? 8 : 1}
              />
            </>
          ) : (
            <SecretField
              label="API Token / 会话 Token"
              value={tokenInput}
              onChange={setTokenInput}
              placeholder="deepsonar_… 或 deepsonar_user_…"
              autoComplete="off"
              required
              monoClass="ds-input-mono text-[12px]"
              revealLabel="显示 Token"
              hideLabel="隐藏 Token"
              hint="默认隐藏明文，用户会话与 API Token 会分开保存在本机。"
            />
          )}

          {alertMessage && (
            <div className="ds-inline-alert" role="alert">
              {alertMessage}
            </div>
          )}

          <button
            type="submit"
            disabled={busy}
            className="ds-primary-btn mt-1 w-full justify-center"
          >
            {busy ? "处理中…" : mode === "bootstrap" ? "创建并登录" : "登录"}
          </button>
        </form>
      </div>
    </div>
  );
}
