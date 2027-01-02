/**
 * Web 鉴权：用户会话（deepsonar_session）与平台 API Token（deepsonar_api_token）分存；
 * 请求时会话优先。登录写会话；登录页「API Token」模式写 API Token。
 * 会话失效时仅清理用户会话并跳转登录页，绝不删除本机独立保存的 API Token，
 * 也不把独立 API Token 自动当作已登录用户留在管理页。
 */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { Navigate, useLocation } from "react-router-dom";
import {
  api,
  getLocalToken,
  getSessionToken,
  setLocalToken,
  setSessionToken,
  type AuthMe,
  type AuthStatus,
  type PublicUser,
} from "./api";
import {
  captureAuthRequestSnapshot,
  clearUserSessionOnly,
  getAuthGeneration,
  isUnauthorizedError,
  normalizeReturnPath,
  subscribeUserSessionExpired,
  withAbortableTimeout,
} from "./auth-session";
import { isAccessDeniedError } from "./workbench-report-polling";
import { AUTH_STATUS_UNAVAILABLE, resolveAuthStatusReadiness } from "./auth-status";

interface AuthContextValue {
  loading: boolean;
  status: AuthStatus | null;
  statusError: unknown | null;
  /** 最近一次确认的身份和授权范围；确认失败时仍须检查 statusError。 */
  permissionRevision: number | null;
  me: AuthMe | null;
  user: PublicUser | null;
  token: string;
  refresh: () => Promise<void>;
  login: (username: string, password: string) => Promise<void>;
  bootstrap: (username: string, password: string, display_name?: string) => Promise<void>;
  logout: () => Promise<void>;
  setToken: (token: string) => void;
}

const AuthCtx = createContext<AuthContextValue | null>(null);

const AUTH_STATUS_TIMEOUT_MS = 15_000;

export function AuthProvider({ children }: { children: ReactNode }) {
  const [loading, setLoading] = useState(true);
  const [status, setStatus] = useState<AuthStatus | null>(null);
  const [statusError, setStatusError] = useState<unknown | null>(null);
  const [me, setMe] = useState<AuthMe | null>(null);
  const [verified, setVerified] = useState<{ generation: number; scope: string; revision: number } | null>(null);
  const [token, setTokenState] = useState(getLocalToken());

  const statusRef = useRef<AuthStatus | null>(null);
  const meRef = useRef<AuthMe | null>(null);
  const refreshSeqRef = useRef(0);

  const refresh = useCallback(async () => {
    const refreshId = (refreshSeqRef.current += 1);
    const snapshotBeforeStatus = captureAuthRequestSnapshot();
    const accept = (identity: AuthMe, generation: number) => {
      const { actor, user } = identity;
      const scope = JSON.stringify([identity.auth_required, user?.id, actor?.type, actor?.name, actor?.role,
        actor?.project_id, [...new Set(actor?.scopes)].sort()]);
      setVerified(previous => previous?.generation === generation && previous.scope === scope
        ? previous : { generation, scope, revision: refreshId });
      meRef.current = identity;
      setMe(identity);
      setStatusError(null);
    };
    try {
      // 鉴权探针没有超时会把用户永久留在「检查登录状态…」；超时后走已有错误态并提供重试。
      const st = await withAbortableTimeout(
        (signal) => api.authStatus(signal),
        AUTH_STATUS_TIMEOUT_MS,
        "auth status timeout",
      );
      if (refreshId !== refreshSeqRef.current || snapshotBeforeStatus.generation !== getAuthGeneration()) return;
      statusRef.current = st;
      setStatus(st);
      if (!st.auth_required) {
        const devMe: AuthMe = {
          auth_required: false,
          authenticated: true,
          actor: { type: "internal", name: "dev", role: null, scopes: ["admin"] },
          user: null,
        };
        accept(devMe, snapshotBeforeStatus.generation);
        return;
      }
      const snapshot = captureAuthRequestSnapshot();
      if (!snapshot.token) {
        const unauthed: AuthMe = { auth_required: true, authenticated: false, actor: null, user: null };
        setVerified(null);
        setStatusError(null);
        meRef.current = unauthed;
        setMe(unauthed);
        setTokenState("");
        return;
      }
      try {
        const m = await withAbortableTimeout(
          (signal) => api.authMe(signal),
          AUTH_STATUS_TIMEOUT_MS,
          "auth me timeout",
        );
        if (refreshId !== refreshSeqRef.current || snapshot.generation !== getAuthGeneration()) return;
        if (m.auth_required && !m.authenticated) {
          if (snapshot.isUserSession) {
            if (getSessionToken() === snapshot.token) {
              clearUserSessionOnly();
            }
          } else if (getLocalToken() === snapshot.token) {
            setLocalToken("");
          }
          setTokenState(getLocalToken());
          setVerified(null);
          setStatusError(null);
          meRef.current = m;
          setMe(m);
          return;
        }
        accept(m, snapshot.generation);
        setTokenState(getLocalToken());
      } catch (error) {
        if (refreshId !== refreshSeqRef.current || snapshot.generation !== getAuthGeneration()) return;
        if (isUnauthorizedError(error)) {
          if (snapshot.isUserSession) {
            if (getSessionToken() === snapshot.token) {
              clearUserSessionOnly();
            }
          } else if (getLocalToken() === snapshot.token) {
            setLocalToken("");
          }
          const unauthed: AuthMe = { auth_required: true, authenticated: false, actor: null, user: null };
          setTokenState(getLocalToken());
          setVerified(null);
          setStatusError(null);
          meRef.current = unauthed;
          setMe(unauthed);
          return;
        }
        throw error;
      }
    } catch (error) {
      if (refreshId !== refreshSeqRef.current || snapshotBeforeStatus.generation !== getAuthGeneration()) return;
      // 临时失败仅暂停展示，直到整个身份确认成功；明确拒绝则废弃原授权范围。
      if (isAccessDeniedError(error)) setVerified(null);
      setStatusError(error);
      if (!meRef.current?.authenticated) {
        statusRef.current = null;
        setStatus(null);
      }
    } finally {
      if (refreshId === refreshSeqRef.current) {
        setLoading(false);
      }
    }
  }, []);

  const setToken = useCallback((t: string) => {
    if (!t || t !== getLocalToken()) setLocalToken(t);
    const next = getLocalToken();
    setTokenState(next);
    if (next) return;
    refreshSeqRef.current += 1;
    setVerified(null);
    if (statusRef.current?.auth_required === false) {
      void refresh();
      return;
    }
    const signedOut: AuthMe = { auth_required: true, authenticated: false, actor: null, user: null };
    meRef.current = signedOut;
    setMe(signedOut);
    setStatusError(null);
    setLoading(false);
  }, [refresh]);

  useEffect(() => {
    if (!statusRef.current || token) {
      void refresh();
    }
  }, [refresh, token]);

  useEffect(() => {
    return subscribeUserSessionExpired(() => {
      refreshSeqRef.current += 1;
      const unauthed: AuthMe = {
        auth_required: statusRef.current?.auth_required ?? meRef.current?.auth_required ?? true,
        authenticated: false,
        actor: null,
        user: null,
      };
      meRef.current = unauthed;
      setTokenState(getLocalToken());
      setStatusError(null);
      setMe(unauthed);
      setLoading(false);
    });
  }, []);

  const login = useCallback(async (username: string, password: string) => {
    const r = await api.login({ username, password });
    refreshSeqRef.current += 1;
    setSessionToken(r.token);
    setTokenState(getLocalToken());
    const nextMe: AuthMe = {
      auth_required: true,
      authenticated: true,
      actor: {
        type: "user",
        name: r.user.username,
        role: r.user.role,
        scopes: [],
      },
      user: r.user,
    };
    meRef.current = nextMe;
    setStatusError(null);
    setMe(nextMe);
    setLoading(false);
  }, []);

  const bootstrap = useCallback(async (username: string, password: string, display_name?: string) => {
    const r = await api.bootstrap({ username, password, display_name });
    refreshSeqRef.current += 1;
    setSessionToken(r.token);
    setTokenState(getLocalToken());
    const nextMe: AuthMe = {
      auth_required: true,
      authenticated: true,
      actor: {
        type: "user",
        name: r.user.username,
        role: r.user.role,
        scopes: [],
      },
      user: r.user,
    };
    meRef.current = nextMe;
    setStatusError(null);
    setMe(nextMe);
    setStatus((s) => {
      const next = s ? { ...s, has_users: true, bootstrap_available: false } : s;
      statusRef.current = next;
      return next;
    });
    setLoading(false);
  }, []);

  const logout = useCallback(async () => {
    const wasUserSession = Boolean(getSessionToken());
    try {
      await api.logout();
    } catch {
      /* ignore */
    }
    refreshSeqRef.current += 1;
    if (wasUserSession) {
      clearUserSessionOnly();
      setTokenState(getLocalToken());
    } else {
      setToken("");
    }
    const unauthed: AuthMe = {
      auth_required: statusRef.current?.auth_required ?? true,
      authenticated: false,
      actor: null,
      user: null,
    };
    meRef.current = unauthed;
    setStatusError(null);
    setMe(unauthed);
    setLoading(false);
  }, [setToken]);

  const value = useMemo(
    () => ({
      loading,
      status,
      statusError,
      permissionRevision: verified?.generation === getAuthGeneration() ? verified.revision : null,
      me,
      user: me?.user ?? null,
      token,
      refresh,
      login,
      bootstrap,
      logout,
      setToken,
    }),
    [loading, status, statusError, verified, me, token, refresh, login, bootstrap, logout, setToken],
  );

  return <AuthCtx.Provider value={value}>{children}</AuthCtx.Provider>;
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthCtx);
  if (!ctx) throw new Error("useAuth outside AuthProvider");
  return ctx;
}

export function useOptionalAuth(): AuthContextValue | null {
  return useContext(AuthCtx);
}

/** 需要登录时拦截；仅明确关闭鉴权或已登录则放行，status 失败不按开发模式放行 */
export function RequireAuth({ children }: { children: ReactNode }) {
  const { loading, status, statusError, me, refresh } = useAuth();
  const location = useLocation();
  const readiness = resolveAuthStatusReadiness({ loading, status, error: statusError });

  if (readiness.kind === "loading") {
    return (
      <div className="flex h-full items-center justify-center text-[13px] text-zinc-500">
        检查登录状态…
      </div>
    );
  }

  if (readiness.kind === "error" && !me?.authenticated) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center text-[13px] text-zinc-500">
        <p role="alert">{readiness.message || AUTH_STATUS_UNAVAILABLE}</p>
        <button type="button" className="text-[12px] text-zinc-300 underline-offset-2 hover:underline" onClick={() => void refresh()}>
          重试
        </button>
      </div>
    );
  }

  if (status?.auth_required && !me?.authenticated) {
    const returnTo = normalizeReturnPath(`${location.pathname}${location.search}${location.hash}`);
    return <Navigate to="/login" replace state={{ from: returnTo }} />;
  }

  return <>{children}</>;
}
