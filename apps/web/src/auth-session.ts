/**
 * Web 鉴权凭据与会话失效协调器（单一真相源）：
 * - 用户会话（deepsonar_session）与独立保存的平台 API Token（deepsonar_api_token）分存；
 * - 认证模式（deepsonar_auth_mode）保证用户会话过期后只清用户会话、保留独立 API Token，
 *   且绝不把独立保存的 API Token 自动当作已登录用户留在管理页或跳过登录页；
 * - 所有 Web HTTP 请求共用 authFetch：发出前捕获会话代次（generation），收到 401 时
 *   按当前活跃用户会话单飞复核 GET /api/auth/me，防止并发重复复核与旧会话迟到误清。
 */
import { ApiRequestError } from "./login-error";

const SESSION_TOKEN_KEY = "deepsonar_session";
const API_TOKEN_KEY = "deepsonar_api_token";
const AUTH_MODE_KEY = "deepsonar_auth_mode";
const AUTH_VERIFY_TIMEOUT_MS = 15_000;

export type AuthCredentialMode = "session" | "api_token";

export interface AuthRequestSnapshot {
  token: string;
  generation: number;
  isUserSession: boolean;
}

const SESSION_VERIFY_SKIP_PATHS = new Set([
  "/auth/status",
  "/auth/login",
  "/auth/bootstrap",
  "/auth/logout",
  "/auth/me",
]);

let authGeneration = 0;

let pendingVerification: {
  generation: number;
  token: string;
  promise: Promise<void>;
} | null = null;

const sessionExpiredListeners = new Set<() => void>();

function readStorage(key: string): string {
  try {
    return localStorage.getItem(key) ?? "";
  } catch {
    return "";
  }
}

function writeStorage(key: string, value: string): void {
  try {
    if (value) localStorage.setItem(key, value);
    else localStorage.removeItem(key);
  } catch {
    /* ignore storage errors */
  }
}

function getAuthMode(): AuthCredentialMode | "" {
  const raw = readStorage(AUTH_MODE_KEY);
  return raw === "session" || raw === "api_token" ? raw : "";
}

function setAuthMode(mode: AuthCredentialMode | ""): void {
  writeStorage(AUTH_MODE_KEY, mode);
}

function bumpAuthGeneration(): number {
  authGeneration += 1;
  return authGeneration;
}

export function getAuthGeneration(): number {
  return authGeneration;
}

/** 用户会话明文形如 deepsonar_user_<env>_<prefix>_<secret> */
export function isUserSessionToken(token: string): boolean {
  return token.startsWith("deepsonar_user_");
}

export function getSessionToken(): string {
  return readStorage(SESSION_TOKEN_KEY);
}

export function setSessionToken(token: string): void {
  writeStorage(SESSION_TOKEN_KEY, token);
  if (token) {
    setAuthMode("session");
  }
  bumpAuthGeneration();
}

export function getApiAccessToken(): string {
  return readStorage(API_TOKEN_KEY);
}

export function setApiAccessToken(token: string): void {
  const prevActive = getLocalToken();
  writeStorage(API_TOKEN_KEY, token);
  if (getLocalToken() !== prevActive) {
    bumpAuthGeneration();
  }
}

/**
 * 当前请求实际使用的 Bearer（会话优先）。
 * 当认证模式锁定为用户会话（例如用户会话过期或退出后），即使本机独立保存了
 * deepsonar_api_token，也绝不自动回退为已登录凭据。
 */
export function getLocalToken(): string {
  const session = getSessionToken();
  if (session) return session;
  if (getAuthMode() === "session") return "";
  return getApiAccessToken();
}

/**
 * 写入鉴权材料：空串清空全部本地登录态与模式；用户会话 / API Token 按格式分流。
 * 写入用户会话时保留独立保存的 API Token；显式粘贴 API Token 时切换为 api_token 模式并清掉会话。
 */
export function setLocalToken(token: string): void {
  if (!token) {
    writeStorage(SESSION_TOKEN_KEY, "");
    writeStorage(API_TOKEN_KEY, "");
    setAuthMode("");
    bumpAuthGeneration();
    return;
  }
  if (isUserSessionToken(token)) {
    writeStorage(SESSION_TOKEN_KEY, token);
    setAuthMode("session");
    bumpAuthGeneration();
  } else {
    writeStorage(SESSION_TOKEN_KEY, "");
    writeStorage(API_TOKEN_KEY, token);
    setAuthMode("api_token");
    bumpAuthGeneration();
  }
}

/**
 * 仅清理过期或已退出的用户会话：
 * - 删除 deepsonar_session；
 * - 完好保留本机独立保存的 deepsonar_api_token；
 * - 锁定认证模式为 "session"，防止 refresh() 或页面刷新误把独立 API Token 当作已登录用户。
 */
export function clearUserSessionOnly(): void {
  writeStorage(SESSION_TOKEN_KEY, "");
  setAuthMode("session");
  bumpAuthGeneration();
}

/** 展示用：保留前缀，遮住 secret（不用于鉴权） */
export function maskTokenForDisplay(token: string): string {
  if (!token) return "";
  const m = token.match(/^(deepsonar_(?:user_)?[a-z0-9]+_[0-9a-f]{8})_([A-Za-z0-9_-]+)$/i);
  if (m) return `${m[1]}_${"•".repeat(Math.min(12, m[2].length))}`;
  if (token.length <= 16) return "•".repeat(token.length);
  return `${token.slice(0, 12)}${"•".repeat(8)}…`;
}

export function captureAuthRequestSnapshot(): AuthRequestSnapshot {
  const session = getSessionToken();
  if (session) {
    return {
      token: session,
      generation: authGeneration,
      isUserSession: true,
    };
  }
  const token = getLocalToken();
  return {
    token,
    generation: authGeneration,
    isUserSession: false,
  };
}

function normalizeHeadersRecord(headers?: HeadersInit): Record<string, string> {
  if (!headers) return {};
  if (headers instanceof Headers) {
    const out: Record<string, string> = {};
    headers.forEach((value, key) => {
      out[key] = value;
    });
    return out;
  }
  if (Array.isArray(headers)) {
    const out: Record<string, string> = {};
    for (const [key, value] of headers) {
      out[key] = value;
    }
    return out;
  }
  return { ...headers };
}

export function buildAuthHeaders(
  token: string = getLocalToken(),
  extra?: HeadersInit,
): Record<string, string> {
  const merged = normalizeHeadersRecord(extra);
  if (!token) return merged;
  const hasAuthHeader = Object.keys(merged).some((key) => key.toLowerCase() === "authorization");
  if (hasAuthHeader) return merged;
  return { Authorization: `Bearer ${token}`, ...merged };
}

function normalizeApiPath(path: string): string {
  const withoutHash = path.split("#", 1)[0] ?? path;
  const withoutQuery = withoutHash.split("?", 1)[0] ?? withoutHash;
  if (withoutQuery.startsWith("/api/")) return withoutQuery.slice(4);
  if (withoutQuery === "/api") return "/";
  return withoutQuery.startsWith("/") ? withoutQuery : `/${withoutQuery}`;
}

export function isUnauthorizedError(error: unknown): boolean {
  if (error instanceof ApiRequestError) return error.status === 401;
  if (error && typeof error === "object" && "status" in error) {
    return (error as { status?: unknown }).status === 401;
  }
  return false;
}

/** 仅允许站内相对路径（保留 pathname + search + hash），阻止外链、协议相对地址及 /login 循环。 */
export function normalizeReturnPath(raw: unknown): string {
  if (typeof raw !== "string") return "/";
  const trimmed = raw.trim();
  if (!trimmed.startsWith("/") || trimmed.startsWith("//") || trimmed.startsWith("/\\")) {
    return "/";
  }
  if (trimmed === "/login" || trimmed.startsWith("/login?") || trimmed.startsWith("/login#")) {
    return "/";
  }
  return trimmed;
}

export function subscribeUserSessionExpired(listener: () => void): () => void {
  sessionExpiredListeners.add(listener);
  return () => {
    sessionExpiredListeners.delete(listener);
  };
}

function emitUserSessionExpired(): void {
  for (const listener of [...sessionExpiredListeners]) {
    try {
      listener();
    } catch {
      /* ignore listener failure */
    }
  }
}

export function withAbortableTimeout<T>(
  run: (signal?: AbortSignal) => Promise<T>,
  ms: number,
  message: string,
): Promise<T> {
  const controller = typeof AbortController === "function" ? new AbortController() : null;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      controller?.abort();
      reject(new Error(message));
    }, ms);
    try {
      run(controller?.signal).then(
        (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        (error) => {
          clearTimeout(timer);
          reject(error);
        },
      );
    } catch (error) {
      clearTimeout(timer);
      reject(error);
    }
  });
}

function verifyUserSessionWithMe(snapshot: AuthRequestSnapshot): Promise<void> {
  if (
    !snapshot.isUserSession ||
    snapshot.generation !== authGeneration ||
    getSessionToken() !== snapshot.token
  ) {
    return Promise.resolve();
  }

  if (
    pendingVerification &&
    pendingVerification.generation === snapshot.generation &&
    pendingVerification.token === snapshot.token
  ) {
    return pendingVerification.promise;
  }

  const verificationPromise = (async () => {
    let res: Response;
    try {
      res = await withAbortableTimeout(
        (signal) =>
          fetch("/api/auth/me", {
            method: "GET",
            headers: { Authorization: `Bearer ${snapshot.token}` },
            cache: "no-store",
            ...(signal ? { signal } : {}),
          }),
        AUTH_VERIFY_TIMEOUT_MS,
        "auth me verify timeout",
      );
    } catch {
      // 网络错误或超时：绝不清掉当前已登录会话
      return;
    }

    let sessionInvalid = false;
    if (res.status === 401) {
      sessionInvalid = true;
    } else if (res.ok) {
      try {
        const body = (await res.json()) as { auth_required?: boolean; authenticated?: boolean } | null;
        if (body && body.auth_required === true && body.authenticated === false) {
          sessionInvalid = true;
        }
      } catch {
        // 响应损坏时保守保留现状
        return;
      }
    } else {
      // 5xx / 429 / 403 等非 401 响应不作为会话过期依据
      return;
    }

    if (!sessionInvalid) return;

    // 二次代次检查：复核期间若已切换/重新登录新会话，绝不清除新会话
    if (authGeneration !== snapshot.generation || getSessionToken() !== snapshot.token) {
      return;
    }

    clearUserSessionOnly();
    emitUserSessionExpired();
  })();

  const entry = {
    generation: snapshot.generation,
    token: snapshot.token,
    promise: verificationPromise,
  };
  pendingVerification = entry;
  void verificationPromise.finally(() => {
    if (pendingVerification === entry) {
      pendingVerification = null;
    }
  });
  return verificationPromise;
}

export function handleUnauthorizedResponse(snapshot: AuthRequestSnapshot, apiPath: string): Promise<void> {
  const cleanPath = normalizeApiPath(apiPath);
  if (SESSION_VERIFY_SKIP_PATHS.has(cleanPath)) {
    return Promise.resolve();
  }
  return verifyUserSessionWithMe(snapshot);
}

/** 供 WebSocket 4401 等无 HTTP 响应对象路径复用同一单飞复核通道。 */
export function reverifyActiveUserSession(): Promise<void> {
  return verifyUserSessionWithMe(captureAuthRequestSnapshot());
}

/**
 * Web 全量 API 请求统一 fetch 封装：
 * - 自动注入当前活跃 Bearer（保持 plain object headers 形态）；
 * - 捕获发出请求时的会话代次；
 * - 遇到 401 时按当前用户会话单飞复核 `/api/auth/me`，不吞原始响应。
 */
export async function authFetch(path: string, init?: RequestInit): Promise<Response> {
  const snapshot = captureAuthRequestSnapshot();
  const headers = buildAuthHeaders(snapshot.token, init?.headers);
  const url = path.startsWith("/api/") || path === "/api" ? path : `/api${path}`;
  const res = await fetch(url, { ...init, headers });
  if (res.status === 401) {
    void handleUnauthorizedResponse(snapshot, path);
  }
  return res;
}
