import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { act, useEffect, useState } from "react";
import { JSDOM } from "jsdom";
import { createMemoryRouter, RouterProvider, useLocation } from "react-router-dom";
import { api, type AuthMe, type PublicUser } from "./api";
import { AuthProvider, RequireAuth, useAuth } from "./auth";
import { normalizeReturnPath, setLocalToken } from "./auth-session";
import { surfaceTreeApi } from "./canvas/surface-tree-api";
import { deliveryAutomationApi } from "./delivery-automation-api";
import { LoginPage } from "./pages/LoginPage";
import { projectKnowledgeApi } from "./ProjectKnowledgeApi";
import { trafficAuditApi } from "./traffic-audit-api";
import { workspaceSnapshotsApi, type WorkspaceSnapshotItem } from "./workspace-snapshots-api";

const SESSION_V1 = "deepsonar_user_dev_1111aaaa_syntheticSessionTokenV1";
const SESSION_V2 = "deepsonar_user_dev_2222bbbb_syntheticSessionTokenV2";
const SAVED_API_TOKEN = "deepsonar_dev_9999ffff_syntheticSavedApiToken";

const ALICE_USER: PublicUser = {
  id: "00000000-0000-4000-8000-000000000001",
  username: "alice",
  display_name: "Alice",
  role: "admin",
  status: "active",
  last_login_at: "2026-12-22T00:00:00.000Z",
  created_at: "2026-12-01T00:00:00.000Z",
};

const AUTH_STATUS_REQUIRED = {
  auth_required: true,
  has_users: true,
  bootstrap_available: false,
  default_admin_credentials_active: false,
  session_ttl_days: 7,
};

function userMe(user: PublicUser = ALICE_USER): AuthMe {
  return {
    auth_required: true,
    authenticated: true,
    actor: { type: "user", name: user.username, role: user.role, scopes: ["admin"] },
    user,
  };
}

function apiTokenMe(): AuthMe {
  return {
    auth_required: true,
    authenticated: true,
    actor: { type: "api_token", name: "ci-automation", role: null, scopes: ["projects:read"] },
    user: null,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function readAuthHeader(init?: RequestInit): string {
  const headers = init?.headers;
  if (!headers) return "";
  if (headers instanceof Headers) return headers.get("authorization") ?? "";
  if (Array.isArray(headers)) {
    const found = headers.find(([k]) => k.toLowerCase() === "authorization");
    return found?.[1] ?? "";
  }
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === "authorization") return String(v);
  }
  return "";
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function setInputValue(el: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")!.set!;
  setter.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
}

async function flushMicrotasks(rounds = 8): Promise<void> {
  await act(async () => {
    for (let i = 0; i < rounds; i += 1) {
      await Promise.resolve();
    }
  });
}

async function setupDom(context: TestContext, initialStorage: Record<string, string> = {}) {
  const dom = new JSDOM("<!doctype html><div id='root'></div>", { url: "http://127.0.0.1/" });
  const replacements: Record<string, unknown> = {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    HTMLInputElement: dom.window.HTMLInputElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    Event: dom.window.Event,
    MouseEvent: dom.window.MouseEvent,
    localStorage: dom.window.localStorage,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(
    Object.keys(replacements).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
  );
  const originalFetch = globalThis.fetch;
  for (const [key, value] of Object.entries(replacements)) {
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  // 确保每次用例以干净代次和存储启动
  setLocalToken("");
  for (const [k, v] of Object.entries(initialStorage)) {
    dom.window.localStorage.setItem(k, v);
  }

  const { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.window.document.getElementById("root")!);
  let unmounted = false;

  context.after(async () => {
    if (!unmounted) {
      await act(async () => {
        root.unmount();
      });
      unmounted = true;
    }
    setLocalToken("");
    globalThis.fetch = originalFetch;
    dom.window.close();
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  });

  return {
    dom,
    doc: dom.window.document,
    root,
    async unmount() {
      if (!unmounted) {
        await act(async () => {
          root.unmount();
        });
        unmounted = true;
      }
    },
  };
}

test("过期会话只卸载受保护页一次、停止真实定时轮询，重登后恢复完整站内地址且绝不重放失败写请求", async (context) => {
  const env = await setupDom(context, { deepsonar_session: SESSION_V1 });
  context.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  context.after(() => context.mock.timers.reset());

  let activeSession = SESSION_V1;
  let sessionExpired = false;
  let projectPollCalls = 0;
  let writeCalls = 0;
  let meVerifyCalls = 0;
  let mountCount = 0;
  let unmountCount = 0;
  const pollBearers: string[] = [];

  globalThis.fetch = (async (input, init) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    const auth = readAuthHeader(init);
    const bearer = auth.startsWith("Bearer ") ? auth.slice(7) : "";

    if (url === "/api/auth/status") return jsonResponse(AUTH_STATUS_REQUIRED);
    if (url === "/api/auth/login" && method === "POST") {
      const body = JSON.parse(String(init?.body ?? "{}")) as { username?: string; password?: string };
      if (body.username === "alice" && body.password === "correct-pass") {
        activeSession = SESSION_V2;
        sessionExpired = false;
        return jsonResponse({ user: ALICE_USER, token: SESSION_V2, expires_at: "2026-12-29T00:00:00.000Z" });
      }
      return jsonResponse({ error: "用户名或密码错误", error_code: "BAD_CREDENTIALS" }, 401);
    }
    if (url === "/api/auth/me") {
      if (sessionExpired && bearer === SESSION_V1) {
        meVerifyCalls += 1;
        return jsonResponse({ error: "会话无效或已过期" }, 401);
      }
      if (bearer === activeSession) return jsonResponse(userMe());
      return jsonResponse({ error: "会话无效或已过期" }, 401);
    }
    if (url === "/api/projects" && method === "GET") {
      projectPollCalls += 1;
      pollBearers.push(bearer);
      if (sessionExpired || bearer !== activeSession) {
        return jsonResponse({ error: "会话无效或已过期" }, 401);
      }
      return jsonResponse([]);
    }
    if (url === "/api/projects" && method === "POST") {
      writeCalls += 1;
      if (sessionExpired || bearer !== activeSession) {
        return jsonResponse({ error: "会话无效或已过期" }, 401);
      }
      return jsonResponse({ id: "p-new", name: "draft", description: "", status: "active" }, 201);
    }
    throw new Error(`unexpected fetch: ${method} ${url}`);
  }) as typeof fetch;

  function PollingProtectedPage() {
    const loc = useLocation();
    const [writeError, setWriteError] = useState("");
    useEffect(() => {
      mountCount += 1;
      const poll = () => {
        void api.projects().catch(() => {});
      };
      poll();
      const timer = setInterval(poll, 5_000);
      return () => {
        clearInterval(timer);
        unmountCount += 1;
      };
    }, []);
    return (
      <div data-testid="protected-page">
        <span data-testid="current-url">{`${loc.pathname}${loc.search}${loc.hash}`}</span>
        <button
          type="button"
          data-testid="submit-write"
          onClick={() => {
            void api.createProject({ name: "draft" }).catch((err) => setWriteError(String(err)));
          }}
        >
          创建项目
        </button>
        {writeError && <span data-testid="write-error">{writeError}</span>}
      </div>
    );
  }

  const targetUrl = "/projects/proj-1/tasks/canvas-9?tab=findings&severity=high#finding-42";
  const router = createMemoryRouter(
    [
      { path: "/login", element: <LoginPage /> },
      {
        path: "*",
        element: (
          <RequireAuth>
            <PollingProtectedPage />
          </RequireAuth>
        ),
      },
    ],
    { initialEntries: [targetUrl] },
  );
  context.after(() => router.dispose());

  await act(async () => {
    env.root.render(
      <AuthProvider>
        <RouterProvider router={router} />
      </AuthProvider>,
    );
  });
  await flushMicrotasks();

  assert.equal(env.doc.querySelector('[data-testid="current-url"]')?.textContent, targetUrl);
  assert.equal(mountCount, 1);
  assert.equal(unmountCount, 0);
  assert.equal(projectPollCalls, 1);

  // 推进一个正常轮询周期，确认真实定时器正在发起请求
  await act(async () => {
    context.mock.timers.tick(5_000);
  });
  await flushMicrotasks();
  assert.equal(projectPollCalls, 2);

  // 服务端判当前会话过期；此时触发一次写请求（收到 401）
  sessionExpired = true;
  const writeBtn = env.doc.querySelector<HTMLButtonElement>('[data-testid="submit-write"]')!;
  await act(async () => {
    writeBtn.click();
  });
  await flushMicrotasks();

  assert.equal(writeCalls, 1);
  assert.equal(meVerifyCalls, 1, "并发/单次过期只复核一次 /auth/me");
  assert.equal(unmountCount, 1, "受保护页面必须精确卸载一次");
  assert.equal(router.state.location.pathname, "/login");
  assert.equal(env.dom.window.localStorage.getItem("deepsonar_session"), null);

  // 跳转到登录页后再推进 3 个轮询周期：轮询请求计数与卸载计数必须冻结不再变化
  const pollsAtRedirect = projectPollCalls;
  await act(async () => {
    context.mock.timers.tick(5_000);
    context.mock.timers.tick(5_000);
    context.mock.timers.tick(5_000);
  });
  await flushMicrotasks();
  assert.equal(projectPollCalls, pollsAtRedirect, "跳转登录页后旧页面定时轮询必须彻底停止");
  assert.equal(unmountCount, 1, "清理逻辑不得重复执行");
  assert.equal(writeCalls, 1);

  // 使用真实登录表单重新登录，断言恢复完整路径+查询参数+锚点，且不自动重放此前失败的写请求
  const usernameInput = env.doc.querySelector<HTMLInputElement>('input[autocomplete="username"]')!;
  const passwordInput = env.doc.querySelector<HTMLInputElement>('input[autocomplete="current-password"]')!;
  const submitBtn = env.doc.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  await act(async () => {
    setInputValue(usernameInput, "alice");
    setInputValue(passwordInput, "correct-pass");
  });
  await act(async () => {
    submitBtn.click();
  });
  await flushMicrotasks();

  assert.equal(router.state.location.pathname, "/projects/proj-1/tasks/canvas-9");
  assert.equal(router.state.location.search, "?tab=findings&severity=high");
  assert.equal(router.state.location.hash, "#finding-42");
  assert.equal(env.doc.querySelector('[data-testid="current-url"]')?.textContent, targetUrl);
  assert.equal(mountCount, 2);
  assert.equal(writeCalls, 1, "重新登录后绝不得自动重放之前失败的写请求");

  // 确认新会话恢复正常轮询并携带新会话令牌
  const pollsAfterRelogin = projectPollCalls;
  await act(async () => {
    context.mock.timers.tick(5_000);
  });
  await flushMicrotasks();
  assert.equal(projectPollCalls, pollsAfterRelogin + 1);
  assert.equal(pollBearers.at(-1), SESSION_V2);
});

test("用户会话与独立 API Token 共存时，会话过期只清过期会话、保留 API Token，且绝不自动以 API Token 保持登录", async (context) => {
  const env = await setupDom(context, {
    deepsonar_session: SESSION_V1,
    deepsonar_api_token: SAVED_API_TOKEN,
  });

  let sessionV1Valid = true;
  let activeSession = SESSION_V1;
  const apiTokenUsedForRequests: string[] = [];

  globalThis.fetch = (async (input, init) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    const auth = readAuthHeader(init);
    const bearer = auth.startsWith("Bearer ") ? auth.slice(7) : "";
    if (bearer === SAVED_API_TOKEN) {
      apiTokenUsedForRequests.push(`${method} ${url}`);
    }

    if (url === "/api/auth/status") return jsonResponse(AUTH_STATUS_REQUIRED);
    if (url === "/api/auth/login" && method === "POST") {
      activeSession = SESSION_V2;
      return jsonResponse({ user: ALICE_USER, token: SESSION_V2, expires_at: "2026-12-29T00:00:00.000Z" });
    }
    if (url === "/api/auth/me") {
      if (bearer === SAVED_API_TOKEN) return jsonResponse(apiTokenMe());
      if (bearer === SESSION_V1 && sessionV1Valid) return jsonResponse(userMe());
      if (bearer === SESSION_V2 && activeSession === SESSION_V2) return jsonResponse(userMe());
      return jsonResponse({ error: "会话无效或已过期" }, 401);
    }
    if (url === "/api/projects") {
      if (bearer === SESSION_V1 && sessionV1Valid) return jsonResponse([]);
      if (bearer === SESSION_V2 && activeSession === SESSION_V2) return jsonResponse([]);
      if (bearer === SAVED_API_TOKEN) return jsonResponse([]);
      return jsonResponse({ error: "会话无效或已过期" }, 401);
    }
    throw new Error(`unexpected fetch: ${method} ${url}`);
  }) as typeof fetch;

  let exposedRefresh: (() => Promise<void>) | null = null;
  function ProtectedView() {
    const { me, refresh } = useAuth();
    exposedRefresh = refresh;
    return <div data-testid="actor-type">{me?.actor?.type ?? "none"}</div>;
  }
  function LoginSpy() {
    const { refresh } = useAuth();
    exposedRefresh = refresh;
    return <LoginPage />;
  }

  const createAppRouter = (entry: string) =>
    createMemoryRouter(
      [
        { path: "/login", element: <LoginSpy /> },
        { path: "*", element: <RequireAuth><ProtectedView /></RequireAuth> },
      ],
      { initialEntries: [entry] },
    );

  const router1 = createAppRouter("/projects?status=active#list");
  context.after(() => router1.dispose());

  await act(async () => {
    env.root.render(<AuthProvider><RouterProvider router={router1} /></AuthProvider>);
  });
  await flushMicrotasks();
  assert.equal(env.doc.querySelector('[data-testid="actor-type"]')?.textContent, "user");

  // 用户会话过期，业务请求收到 401
  sessionV1Valid = false;
  await act(async () => {
    await assert.rejects(api.projects(), /401/);
  });
  await flushMicrotasks();

  assert.equal(router1.state.location.pathname, "/login", "用户会话过期必须进入登录页");
  assert.equal(env.dom.window.localStorage.getItem("deepsonar_session"), null, "必须清理过期用户会话");
  assert.equal(
    env.dom.window.localStorage.getItem("deepsonar_api_token"),
    SAVED_API_TOKEN,
    "绝不能删除本机独立保存的 API Token",
  );
  assert.equal(apiTokenUsedForRequests.length, 0, "会话过期后绝不能自动拿独立 API Token 认证或留在管理页");

  // 即使在登录页主动触发 refresh() 或模拟刷新整页重新访问受保护路由，也不能误用独立 API Token 自动登入
  await act(async () => {
    await exposedRefresh?.();
  });
  await flushMicrotasks();
  assert.equal(router1.state.location.pathname, "/login");
  assert.equal(apiTokenUsedForRequests.length, 0);

  // 模拟整页刷新（卸载旧实例并全新挂载 AuthProvider + Router，尝试打开受保护页）
  const router2 = createAppRouter("/projects?status=active#list");
  context.after(() => router2.dispose());
  await act(async () => {
    env.root.render(null);
  });
  await act(async () => {
    env.root.render(
      <AuthProvider key="reloaded">
        <RouterProvider key="reloaded" router={router2} />
      </AuthProvider>,
    );
  });
  await flushMicrotasks();
  assert.equal(router2.state.location.pathname, "/login", "刷新页面后仍须停在登录页，不得自动用独立 API Token 跳过登录");
  assert.equal(env.dom.window.localStorage.getItem("deepsonar_api_token"), SAVED_API_TOKEN);
  assert.equal(apiTokenUsedForRequests.length, 0);

  // 账号密码重登后回到原页，且独立 API Token 仍完好保留
  await act(async () => {
    setInputValue(env.doc.querySelector<HTMLInputElement>('input[autocomplete="username"]')!, "alice");
    setInputValue(env.doc.querySelector<HTMLInputElement>('input[autocomplete="current-password"]')!, "ok");
  });
  await act(async () => {
    env.doc.querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
  });
  await flushMicrotasks();
  assert.equal(router2.state.location.pathname, "/projects");
  assert.equal(router2.state.location.search, "?status=active");
  assert.equal(router2.state.location.hash, "#list");
  assert.equal(env.doc.querySelector('[data-testid="actor-type"]')?.textContent, "user");
  assert.equal(env.dom.window.localStorage.getItem("deepsonar_api_token"), SAVED_API_TOKEN);
  assert.equal(apiTokenUsedForRequests.length, 0);

  // 再次令新会话过期，并在登录页显式切到「API Token」模式提交，验证显式使用 API Token 登录仍正常可用
  activeSession = "";
  await act(async () => {
    await assert.rejects(api.projects(), /401/);
  });
  await flushMicrotasks();
  assert.equal(router2.state.location.pathname, "/login");

  const apiTab = [...env.doc.querySelectorAll<HTMLButtonElement>('button[role="tab"]')].find((b) =>
    b.textContent?.includes("API Token"),
  )!;
  await act(async () => {
    apiTab.click();
  });
  const tokenInput = env.doc.querySelector<HTMLInputElement>('input[autocomplete="off"]')!;
  await act(async () => {
    setInputValue(tokenInput, SAVED_API_TOKEN);
  });
  await act(async () => {
    env.doc.querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
  });
  await flushMicrotasks();
  assert.equal(router2.state.location.pathname, "/projects");
  assert.equal(env.doc.querySelector('[data-testid="actor-type"]')?.textContent, "api_token");
  assert.ok(apiTokenUsedForRequests.includes("GET /api/auth/me"));
});

test("冷启动时 /auth/me 遇 503 绝不清除已保存会话，重试恢复后直接进入管理页", async (context) => {
  const env = await setupDom(context, {
    deepsonar_session: SESSION_V1,
    deepsonar_api_token: SAVED_API_TOKEN,
  });

  let meFailOnce = true;
  globalThis.fetch = (async (input) => {
    const url = String(input);
    if (url === "/api/auth/status") return jsonResponse(AUTH_STATUS_REQUIRED);
    if (url === "/api/auth/me") {
      if (meFailOnce) {
        meFailOnce = false;
        return jsonResponse({ error: "temporary outage" }, 503);
      }
      return jsonResponse(userMe());
    }
    throw new Error(`unexpected fetch: ${url}`);
  }) as typeof fetch;

  const router = createMemoryRouter(
    [
      { path: "/login", element: <div data-testid="login">login</div> },
      { path: "*", element: <RequireAuth><div data-testid="ready">ready</div></RequireAuth> },
    ],
    { initialEntries: ["/projects?q=1"] },
  );
  context.after(() => router.dispose());

  await act(async () => {
    env.root.render(<AuthProvider><RouterProvider router={router} /></AuthProvider>);
  });
  await flushMicrotasks();

  // 首次 /auth/me 503：停在错误重试态，绝不删除本地会话或跳去登录页
  assert.equal(env.dom.window.localStorage.getItem("deepsonar_session"), SESSION_V1);
  assert.equal(env.dom.window.localStorage.getItem("deepsonar_api_token"), SAVED_API_TOKEN);
  assert.equal(router.state.location.pathname, "/projects");
  const retryBtn = [...env.doc.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.includes("重试"))!;
  assert.ok(retryBtn, "冷启动鉴权服务 503 时应呈现重试入口");

  // 点击重试后恢复进入受保护页面
  await act(async () => {
    retryBtn.click();
  });
  await flushMicrotasks();
  assert.equal(env.doc.querySelector('[data-testid="ready"]')?.textContent, "ready");
});

test("AuthProvider.refresh() 遇到 5xx、网络错误或超时绝不清当前会话，仅明确 401 时清理并跳登录页", async (context) => {
  const env = await setupDom(context, {
    deepsonar_session: SESSION_V1,
    deepsonar_api_token: SAVED_API_TOKEN,
  });
  context.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  context.after(() => context.mock.timers.reset());

  type FaultMode = "ok" | "me_503" | "me_network" | "me_timeout" | "status_502" | "status_network" | "status_timeout" | "me_401";
  let mode: FaultMode = "ok";

  globalThis.fetch = (async (input) => {
    const url = String(input);
    if (url === "/api/auth/status") {
      if (mode === "status_502") return jsonResponse({ error: "bad gateway" }, 502);
      if (mode === "status_network") throw new TypeError("Failed to fetch");
      if (mode === "status_timeout") return new Promise<Response>(() => {});
      return jsonResponse(AUTH_STATUS_REQUIRED);
    }
    if (url === "/api/auth/me") {
      if (mode === "me_503") return jsonResponse({ error: "service unavailable" }, 503);
      if (mode === "me_network") throw new TypeError("network reset");
      if (mode === "me_timeout") return new Promise<Response>(() => {});
      if (mode === "me_401") return jsonResponse({ error: "会话无效或已过期" }, 401);
      return jsonResponse(userMe());
    }
    throw new Error(`unexpected fetch: ${url}`);
  }) as typeof fetch;

  let authHandle: ReturnType<typeof useAuth> | null = null;
  function ProtectedProbe() {
    authHandle = useAuth();
    return <div data-testid="probe">{authHandle.me?.authenticated ? "authed" : "guest"}</div>;
  }

  const router = createMemoryRouter(
    [
      { path: "/login", element: <div data-testid="login-view">login</div> },
      { path: "*", element: <RequireAuth><ProtectedProbe /></RequireAuth> },
    ],
    { initialEntries: ["/jobs?status=running"] },
  );
  context.after(() => router.dispose());

  await act(async () => {
    env.root.render(<AuthProvider><RouterProvider router={router} /></AuthProvider>);
  });
  await flushMicrotasks();
  assert.equal(env.doc.querySelector('[data-testid="probe"]')?.textContent, "authed");

  for (const transientFault of ["me_503", "me_network", "status_502", "status_network"] as const) {
    mode = transientFault;
    await act(async () => {
      await authHandle!.refresh();
    });
    await flushMicrotasks();
    assert.equal(env.dom.window.localStorage.getItem("deepsonar_session"), SESSION_V1, `${transientFault} 不得清除用户会话`);
    assert.equal(env.dom.window.localStorage.getItem("deepsonar_api_token"), SAVED_API_TOKEN, `${transientFault} 不得清除 API Token`);
    assert.equal(authHandle!.me?.authenticated, true, `${transientFault} 不得将已登录态置为未登录`);
    assert.equal(router.state.location.pathname, "/jobs", `${transientFault} 不得跳回登录页`);
  }

  for (const timeoutFault of ["me_timeout", "status_timeout"] as const) {
    mode = timeoutFault;
    let refreshDone = false;
    const promise = authHandle!.refresh().then(() => {
      refreshDone = true;
    });
    await act(async () => {
      context.mock.timers.tick(15_001);
      await promise;
    });
    await flushMicrotasks();
    assert.equal(refreshDone, true);
    assert.equal(env.dom.window.localStorage.getItem("deepsonar_session"), SESSION_V1, `${timeoutFault} 超时不得清除用户会话`);
    assert.equal(env.dom.window.localStorage.getItem("deepsonar_api_token"), SAVED_API_TOKEN);
    assert.equal(authHandle!.me?.authenticated, true);
    assert.equal(router.state.location.pathname, "/jobs");
  }

  // 仅当服务端明确返回 401 时，才清理用户会话并进入登录页（且仍保留独立 API Token）
  mode = "me_401";
  await act(async () => {
    await authHandle!.refresh();
  });
  await flushMicrotasks();
  assert.equal(env.dom.window.localStorage.getItem("deepsonar_session"), null);
  assert.equal(env.dom.window.localStorage.getItem("deepsonar_api_token"), SAVED_API_TOKEN);
  assert.equal(router.state.location.pathname, "/login");
});

test("并发多个 401 只复核一次 /auth/me；复核遇 5xx 不登出，确认 401 后退出一次", async (context) => {
  const env = await setupDom(context, { deepsonar_session: SESSION_V1 });

  let initialized = false;
  let verifyMode: "503" | "401" = "503";
  let meVerifyCalls = 0;

  globalThis.fetch = (async (input) => {
    const url = String(input);
    if (url === "/api/auth/status") return jsonResponse(AUTH_STATUS_REQUIRED);
    if (url === "/api/auth/me") {
      if (!initialized) {
        initialized = true;
        return jsonResponse(userMe());
      }
      meVerifyCalls += 1;
      return verifyMode === "503"
        ? jsonResponse({ error: "db busy" }, 503)
        : jsonResponse({ error: "会话无效或已过期" }, 401);
    }
    return jsonResponse({ error: "会话无效或已过期" }, 401);
  }) as typeof fetch;

  const router = createMemoryRouter(
    [
      { path: "/login", element: <div data-testid="login-view">login</div> },
      { path: "*", element: <RequireAuth><div data-testid="ok">ok</div></RequireAuth> },
    ],
    { initialEntries: ["/findings"] },
  );
  context.after(() => router.dispose());

  await act(async () => {
    env.root.render(<AuthProvider><RouterProvider router={router} /></AuthProvider>);
  });
  await flushMicrotasks();
  assert.equal(env.doc.querySelector('[data-testid="ok"]')?.textContent, "ok");

  // 第一轮：4 个并发请求全部 401，但 /auth/me 瞬态 503 → 合并为 1 次复核且不登出
  verifyMode = "503";
  const round1 = await Promise.allSettled([
    api.projects(),
    api.jobs(),
    projectKnowledgeApi.list("proj-1", {}),
    trafficAuditApi.list("global", {}, {}),
  ]);
  assert.ok(round1.every((r) => r.status === "rejected"));
  await flushMicrotasks();
  assert.equal(meVerifyCalls, 1, "4 个并发 401 只能发出 1 次 /auth/me 复核");
  assert.equal(env.dom.window.localStorage.getItem("deepsonar_session"), SESSION_V1, "复核 503 不得清除会话");
  assert.equal(router.state.location.pathname, "/findings");

  // 第二轮：4 个并发请求再次 401，/auth/me 明确返回 401 → 合并为 1 次复核并退出
  verifyMode = "401";
  await act(async () => {
    const round2 = await Promise.allSettled([
      api.projects(),
      api.jobs(),
      deliveryAutomationApi.getProjectDeliverySummary("proj-1"),
      surfaceTreeApi.getCoverage("canvas-1"),
    ]);
    assert.ok(round2.every((r) => r.status === "rejected"));
  });
  await flushMicrotasks();
  assert.equal(meVerifyCalls, 2, "第二轮并发 401 也只能发出 1 次 /auth/me 复核");
  assert.equal(env.dom.window.localStorage.getItem("deepsonar_session"), null);
  assert.equal(router.state.location.pathname, "/login");
});

test("旧会话迟到的业务 401 与迟到的 /auth/me 401 绝不能清除新登录的会话", async (context) => {
  const env = await setupDom(context, { deepsonar_session: SESSION_V1 });

  let sessionV1Expired = false;
  let activeSession = SESSION_V1;
  const staleBizReq = deferred<Response>();
  const staleMeVerify = deferred<Response>();
  let holdNextMeVerify = false;
  let staleMeCallsAfterRelogin = 0;

  globalThis.fetch = (async (input, init) => {
    const url = String(input);
    const bearer = readAuthHeader(init).replace(/^Bearer\s+/u, "");

    if (url === "/api/auth/status") return jsonResponse(AUTH_STATUS_REQUIRED);
    if (url === "/api/auth/login") {
      activeSession = SESSION_V2;
      return jsonResponse({ user: ALICE_USER, token: SESSION_V2, expires_at: "2026-12-29T00:00:00.000Z" });
    }
    if (url === "/api/auth/me") {
      if (bearer === SESSION_V1 && activeSession === SESSION_V2 && !holdNextMeVerify) {
        staleMeCallsAfterRelogin += 1;
      }
      if (holdNextMeVerify && bearer === SESSION_V1) {
        holdNextMeVerify = false;
        return staleMeVerify.promise;
      }
      if (bearer === SESSION_V1 && !sessionV1Expired) return jsonResponse(userMe());
      if (bearer === SESSION_V2 && activeSession === SESSION_V2) return jsonResponse(userMe());
      return jsonResponse({ error: "会话无效或已过期" }, 401);
    }
    if (url === "/api/jobs") {
      return staleBizReq.promise;
    }
    if (url === "/api/projects") {
      return jsonResponse({ error: "会话无效或已过期" }, 401);
    }
    throw new Error(`unexpected fetch: ${url}`);
  }) as typeof fetch;

  let authHandle: ReturnType<typeof useAuth> | null = null;
  function Protected() {
    authHandle = useAuth();
    return <div data-testid="protected">{authHandle.token}</div>;
  }

  const router = createMemoryRouter(
    [
      { path: "/login", element: <div data-testid="login">login</div> },
      { path: "*", element: <RequireAuth><Protected /></RequireAuth> },
    ],
    { initialEntries: ["/projects"] },
  );
  context.after(() => router.dispose());

  await act(async () => {
    env.root.render(<AuthProvider><RouterProvider router={router} /></AuthProvider>);
  });
  await flushMicrotasks();
  assert.equal(router.state.location.pathname, "/projects");

  // 1) 在旧会话 V1 下发出两个动作：一个挂起的业务请求 staleBizReq，和一个会触发挂起 /auth/me 复核的 401 请求
  const slowJobPromise = api.jobs().catch(() => "rejected");
  sessionV1Expired = true;
  holdNextMeVerify = true;
  await assert.rejects(api.projects(), /401/);

  // 2) 在旧业务请求与旧 /auth/me 复核均未返回前，用户已切换/重登为新会话 V2
  await act(async () => {
    await authHandle!.login("alice", "pass");
  });
  await flushMicrotasks();
  assert.equal(env.dom.window.localStorage.getItem("deepsonar_session"), SESSION_V2);

  // 3) 此时旧 /auth/me 复核迟到返回 401，且旧业务请求也迟到返回 401
  staleMeVerify.resolve(jsonResponse({ error: "会话无效或已过期" }, 401));
  staleBizReq.resolve(jsonResponse({ error: "会话无效或已过期" }, 401));
  assert.equal(await slowJobPromise, "rejected");
  await flushMicrotasks();

  assert.equal(env.dom.window.localStorage.getItem("deepsonar_session"), SESSION_V2, "旧会话迟到响应绝不能清除新会话");
  assert.equal(staleMeCallsAfterRelogin, 0, "旧会话迟到的 401 不得再触发 /auth/me 复核");
  assert.equal(authHandle!.me?.authenticated, true);
  assert.equal(router.state.location.pathname, "/projects");
});

test("登录输错密码、修改密码/用户名输错密码、403 与网络错误均沿用原提示且不触发全局登出", async (context) => {
  const env = await setupDom(context, { deepsonar_session: SESSION_V1 });

  let meCalls = 0;
  globalThis.fetch = (async (input, init) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    if (url === "/api/auth/status") return jsonResponse(AUTH_STATUS_REQUIRED);
    if (url === "/api/auth/me") {
      meCalls += 1;
      return jsonResponse(userMe());
    }
    if (url === "/api/auth/login" && method === "POST") {
      return jsonResponse({ error: "用户名或密码错误", error_code: "BAD_CREDENTIALS" }, 401);
    }
    if (url === "/api/auth/change-password" && method === "POST") {
      return jsonResponse({ error: "当前密码错误" }, 401);
    }
    if (url === "/api/auth/change-username" && method === "POST") {
      return jsonResponse({ error: "当前密码错误" }, 401);
    }
    if (url === "/api/users") {
      return jsonResponse({ error: "scope 不足：需要 admin" }, 403);
    }
    if (url === "/api/jobs") {
      throw new TypeError("Failed to fetch");
    }
    if (url === "/api/projects") {
      return jsonResponse({ error: "internal error" }, 500);
    }
    throw new Error(`unexpected fetch: ${method} ${url}`);
  }) as typeof fetch;

  const router = createMemoryRouter(
    [
      { path: "/login", element: <LoginPage /> },
      { path: "*", element: <RequireAuth><div data-testid="stay">stay</div></RequireAuth> },
    ],
    { initialEntries: ["/settings/access"] },
  );
  context.after(() => router.dispose());

  await act(async () => {
    env.root.render(<AuthProvider><RouterProvider router={router} /></AuthProvider>);
  });
  await flushMicrotasks();
  assert.equal(env.doc.querySelector('[data-testid="stay"]')?.textContent, "stay");
  const baseMeCalls = meCalls;

  // 1) 登录输错密码 401：绝不触发 /auth/me 复核，也不影响已存状态
  await assert.rejects(api.login({ username: "alice", password: "wrong" }), /用户名或密码错误/);
  await flushMicrotasks();
  assert.equal(meCalls, baseMeCalls, "/auth/login 返回 401 不得触发 /auth/me 复核");
  assert.equal(env.dom.window.localStorage.getItem("deepsonar_session"), SESSION_V1);

  // 2) 修改密码输错当前密码 401：/auth/me 仍返回 200，绝不退出登录
  await assert.rejects(
    api.changePassword({ current_password: "wrong", new_password: "new-password-123" }),
    /当前密码错误/,
  );
  await flushMicrotasks();
  assert.equal(env.dom.window.localStorage.getItem("deepsonar_session"), SESSION_V1);
  assert.equal(router.state.location.pathname, "/settings/access");

  // 3) 修改登录名输错当前密码 401：/auth/me 仍返回 200，绝不退出登录
  await assert.rejects(
    api.changeUsername({ current_password: "wrong", new_username: "alice2" }),
    /当前密码错误/,
  );
  await flushMicrotasks();
  assert.equal(env.dom.window.localStorage.getItem("deepsonar_session"), SESSION_V1);
  assert.equal(router.state.location.pathname, "/settings/access");

  const meCallsBeforeNonAuthErrors = meCalls;

  // 4) 403 权限不足、网络错误、500 错误均不触发 /auth/me 复核，也不退出登录
  await assert.rejects(api.listUsers(), /403/);
  await assert.rejects(api.jobs(), /Failed to fetch/);
  await assert.rejects(api.projects(), /500/);
  await flushMicrotasks();
  assert.equal(meCalls, meCallsBeforeNonAuthErrors);
  assert.equal(env.dom.window.localStorage.getItem("deepsonar_session"), SESSION_V1);
  assert.equal(router.state.location.pathname, "/settings/access");

  // 5) 在未登录的真实登录表单输错密码，展示原错误提示且绝不发 /auth/me
  await act(async () => {
    env.root.render(null);
  });
  setLocalToken("");
  const loginRouter = createMemoryRouter([{ path: "/login", element: <LoginPage /> }], {
    initialEntries: ["/login"],
  });
  context.after(() => loginRouter.dispose());
  await act(async () => {
    env.root.render(<AuthProvider key="login-bad-pass"><RouterProvider router={loginRouter} /></AuthProvider>);
  });
  await flushMicrotasks();
  const meCallsOnLoginPage = meCalls;
  await act(async () => {
    setInputValue(env.doc.querySelector<HTMLInputElement>('input[autocomplete="username"]')!, "alice");
    setInputValue(env.doc.querySelector<HTMLInputElement>('input[autocomplete="current-password"]')!, "wrong-pass");
  });
  await act(async () => {
    env.doc.querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
  });
  await flushMicrotasks();
  assert.equal(meCalls, meCallsOnLoginPage);
  assert.match(env.doc.querySelector('[role="alert"]')?.textContent ?? "", /用户名或密码错误/);
});

test("直接文件/下载与独立 API 路径收到 401 时统一触发会话失效复核并跳转登录页", async (context) => {
  const cases: Array<{
    name: string;
    invoke: () => Promise<unknown>;
    expectedError: RegExp;
  }> = [
    {
      name: "报告二进制下载 downloadReport",
      invoke: () => api.downloadReport("report-1", "markdown"),
      expectedError: /登录已失效或未登录/,
    },
    {
      name: "报告附件读取 previewAttachment",
      invoke: () => api.previewAttachment("/reports/report-1/citations/v1", new AbortController().signal),
      expectedError: /登录已失效/,
    },
    {
      name: "工作区快照归档下载 downloadArchive",
      invoke: () =>
        workspaceSnapshotsApi.downloadArchive("proj-1", "canvas-1", {
          id: "snap-1",
          kind: "source_baseline",
          snapshot_version: 1,
          content_sha256: "a".repeat(64),
        } as WorkspaceSnapshotItem),
      expectedError: /会话无效或已过期/,
    },
    {
      name: "数据包下载 downloadExport",
      invoke: () => api.downloadExport("export-1"),
      expectedError: /登录已失效或未登录/,
    },
  ];

  for (const item of cases) {
    await context.test(item.name, async (subCtx) => {
      const env = await setupDom(subCtx, {
        deepsonar_session: SESSION_V1,
        deepsonar_api_token: SAVED_API_TOKEN,
      });
      const originalCreateObjectURL = URL.createObjectURL;
      let objectUrlCreated = 0;
      URL.createObjectURL = () => {
        objectUrlCreated += 1;
        return "blob:should-not-create";
      };
      subCtx.after(() => {
        URL.createObjectURL = originalCreateObjectURL;
      });

      let expired = false;
      let meVerifyCalls = 0;
      globalThis.fetch = (async (input) => {
        const url = String(input);
        if (url === "/api/auth/status") return jsonResponse(AUTH_STATUS_REQUIRED);
        if (url === "/api/auth/me") {
          if (!expired) return jsonResponse(userMe());
          meVerifyCalls += 1;
          return jsonResponse({ error: "会话无效或已过期" }, 401);
        }
        return jsonResponse({ error: "会话无效或已过期" }, 401);
      }) as typeof fetch;

      const router = createMemoryRouter(
        [
          { path: "/login", element: <div data-testid="login-view">login</div> },
          { path: "*", element: <RequireAuth><div data-testid="page">page</div></RequireAuth> },
        ],
        { initialEntries: ["/projects/proj-1/findings?panel=reports#r1"] },
      );
      subCtx.after(() => router.dispose());

      await act(async () => {
        env.root.render(<AuthProvider><RouterProvider router={router} /></AuthProvider>);
      });
      await flushMicrotasks();
      assert.equal(env.doc.querySelector('[data-testid="page"]')?.textContent, "page");

      expired = true;
      await act(async () => {
        await assert.rejects(item.invoke(), item.expectedError);
      });
      await flushMicrotasks();

      assert.equal(meVerifyCalls, 1, `${item.name} 收到 401 必须触发一次 /auth/me 复核`);
      assert.equal(objectUrlCreated, 0, `${item.name} 401 绝不能创建下载 Blob`);
      assert.equal(router.state.location.pathname, "/login");
      assert.equal(
        (router.state.location.state as { from?: string } | null)?.from,
        "/projects/proj-1/findings?panel=reports#r1",
      );
      assert.equal(env.dom.window.localStorage.getItem("deepsonar_session"), null);
      assert.equal(env.dom.window.localStorage.getItem("deepsonar_api_token"), SAVED_API_TOKEN);
    });
  }
});

test("非标准前缀会话 token 通过 login() 写入 deepsonar_session 并与独立 API Token 共存时，仍按用户会话触发失效保护", async (context) => {
  const OPAQUE_SESSION = "opaque_session_token_without_user_prefix_v1";
  const env = await setupDom(context, {
    deepsonar_api_token: SAVED_API_TOKEN,
    deepsonar_auth_mode: "session",
  });

  let opaqueSessionValid = false;
  let meVerifyCalls = 0;
  const apiTokenUsedForRequests: string[] = [];

  globalThis.fetch = (async (input, init) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    const bearer = readAuthHeader(init).replace(/^Bearer\s+/u, "");
    if (bearer === SAVED_API_TOKEN) {
      apiTokenUsedForRequests.push(`${method} ${url}`);
    }

    if (url === "/api/auth/status") return jsonResponse(AUTH_STATUS_REQUIRED);
    if (url === "/api/auth/login" && method === "POST") {
      opaqueSessionValid = true;
      return jsonResponse({ user: ALICE_USER, token: OPAQUE_SESSION, expires_at: "2026-12-29T00:00:00.000Z" });
    }
    if (url === "/api/auth/me") {
      if (bearer === SAVED_API_TOKEN) return jsonResponse(apiTokenMe());
      if (bearer === OPAQUE_SESSION && opaqueSessionValid) return jsonResponse(userMe());
      if (bearer === OPAQUE_SESSION && !opaqueSessionValid) {
        meVerifyCalls += 1;
        return jsonResponse({ error: "会话无效或已过期" }, 401);
      }
      return jsonResponse({ error: "缺少认证" }, 401);
    }
    if (url === "/api/projects") {
      if (bearer === OPAQUE_SESSION && opaqueSessionValid) return jsonResponse([]);
      return jsonResponse({ error: "会话无效或已过期" }, 401);
    }
    throw new Error(`unexpected fetch: ${method} ${url}`);
  }) as typeof fetch;

  const router = createMemoryRouter(
    [
      { path: "/login", element: <LoginPage /> },
      { path: "*", element: <RequireAuth><div data-testid="protected">protected</div></RequireAuth> },
    ],
    { initialEntries: ["/projects?view=all#top"] },
  );
  context.after(() => router.dispose());

  await act(async () => {
    env.root.render(<AuthProvider><RouterProvider router={router} /></AuthProvider>);
  });
  await flushMicrotasks();
  assert.equal(router.state.location.pathname, "/login");

  // 通过账号登录表单写入非标准前缀会话 token：必须落入 deepsonar_session 且绝不覆盖独立 API Token
  await act(async () => {
    setInputValue(env.doc.querySelector<HTMLInputElement>('input[autocomplete="username"]')!, "alice");
    setInputValue(env.doc.querySelector<HTMLInputElement>('input[autocomplete="current-password"]')!, "pass");
  });
  await act(async () => {
    env.doc.querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
  });
  await flushMicrotasks();

  assert.equal(env.dom.window.localStorage.getItem("deepsonar_session"), OPAQUE_SESSION);
  assert.equal(env.dom.window.localStorage.getItem("deepsonar_api_token"), SAVED_API_TOKEN);
  assert.equal(router.state.location.pathname, "/projects");
  assert.equal(router.state.location.search, "?view=all");
  assert.equal(router.state.location.hash, "#top");
  assert.equal(apiTokenUsedForRequests.length, 0);

  // 非标准前缀会话过期：按 deepsonar_session 存储槽判定为 user session，复核后只清会话、保 API Token 并跳转登录页
  opaqueSessionValid = false;
  await act(async () => {
    await assert.rejects(api.projects(), /401/);
  });
  await flushMicrotasks();

  assert.equal(meVerifyCalls, 1);
  assert.equal(router.state.location.pathname, "/login");
  assert.equal((router.state.location.state as { from?: string } | null)?.from, "/projects?view=all#top");
  assert.equal(env.dom.window.localStorage.getItem("deepsonar_session"), null);
  assert.equal(env.dom.window.localStorage.getItem("deepsonar_api_token"), SAVED_API_TOKEN);
  assert.equal(apiTokenUsedForRequests.length, 0);
});

test("normalizeReturnPath 保留站内路径、查询参数与锚点，并拦截外链与 /login 循环", () => {
  assert.equal(
    normalizeReturnPath("/projects/p1/tasks/c1?tab=findings&q=xss#item-2"),
    "/projects/p1/tasks/c1?tab=findings&q=xss#item-2",
  );
  assert.equal(normalizeReturnPath("/"), "/");
  assert.equal(normalizeReturnPath("https://evil.example/phish"), "/");
  assert.equal(normalizeReturnPath("//evil.example/phish"), "/");
  assert.equal(normalizeReturnPath("/\\evil.example/phish"), "/");
  assert.equal(normalizeReturnPath("/login"), "/");
  assert.equal(normalizeReturnPath("/login?from=/projects"), "/");
  assert.equal(normalizeReturnPath("/login#top"), "/");
  assert.equal(normalizeReturnPath(""), "/");
  assert.equal(normalizeReturnPath(null), "/");
});
