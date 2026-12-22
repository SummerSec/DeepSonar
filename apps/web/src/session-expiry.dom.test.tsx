import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { act } from "react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { api, getLocalToken, setLocalToken } from "./api";
import { AuthProvider, RequireAuth } from "./auth";
import { LoginPage } from "./pages/LoginPage";

function Page() {
  const location = useLocation();
  return <span>{location.pathname + location.search + location.hash}</span>;
}

test("expired session unmounts the protected page once and preserves the return URL", async (t) => {
  const dom = new JSDOM("<div id='root'></div>", { url: "http://localhost/" });
  const globals = { window: dom.window, document: dom.window.document, localStorage: dom.window.localStorage,
    HTMLElement: dom.window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true };
  for (const [key, value] of Object.entries(globals)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
    t.after(() => {
      if (original) Object.defineProperty(globalThis, key, original);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
  const { createRoot } = await import("react-dom/client");
  const container = document.getElementById("root")!;
  const root = createRoot(container);
  const old = "deepsonar_user_old";
  const fresh = "deepsonar_user_fresh";
  setLocalToken(old);
  const originalFetch = globalThis.fetch;
  let checks = 0;
  let status = 401;
  let allowLogin = false;
  const valid = () => Response.json({ auth_required: true, authenticated: true });
  let probe: () => Promise<Response> = async () => valid();
  globalThis.fetch = async (input) => {
    switch (String(input)) {
      case "/api/auth/status": return Response.json({ auth_required: true, has_users: true });
      case "/api/auth/me": checks++; return probe();
      case "/api/auth/login": return allowLogin
        ? Response.json({ token: fresh, user: { username: "test", role: "viewer" } })
        : Response.json({ error: "bad password" }, { status: 401 });
      case "/api/platform/claims": return Response.json({ error: "denied" }, { status });
      default: throw Error("unexpected request");
    }
  };
  const denied = () => assert.rejects(api.platformClaims(), new RegExp(`-> ${status}: denied`));
  const from = "/projects/p?tab=tasks#details";
  try {
    await act(async () => root.render(
      <MemoryRouter initialEntries={[from]}>
        <AuthProvider>
          <Routes>
            <Route path="/login" element={<><Page /><LoginPage /></>} />
            <Route path="*" element={<RequireAuth><Page /></RequireAuth>} />
          </Routes>
        </AuthProvider>
      </MemoryRouter>,
    ));
    assert.equal(container.textContent, from);
    status = 403;
    await denied();
    await assert.rejects(api.login({ username: "test", password: "wrong" }), { status: 401 });
    assert.equal(checks, 1);
    status = 401;
    await denied(); // 业务 401，身份仍有效
    probe = async () => { throw Error("offline"); };
    await denied();
    assert.equal(getLocalToken(), old);
    assert.equal(container.textContent, from);

    let resolve!: (response: Response) => void;
    probe = () => new Promise<Response>((done) => { resolve = done; });
    const before = checks;
    await Promise.all([denied(), denied()]);
    assert.equal(checks, before + 1);
    setLocalToken(fresh);
    await act(async () => resolve(new Response(null, { status: 401 })));
    assert.equal(getLocalToken(), fresh);
    assert.equal(container.textContent, from);

    await denied();
    await act(async () => resolve(new Response(null, { status: 401 })));
    assert.equal(getLocalToken(), "");
    assert.ok(container.textContent?.startsWith("/login"));
    assert.ok(container.querySelector("form"));
    probe = async () => valid();
    allowLogin = true;
    await act(async () => {
      container.querySelector("form")!.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true }));
    });
    assert.equal(getLocalToken(), fresh);
    assert.equal(container.textContent, from);
  } finally {
    await act(async () => root.unmount());
    globalThis.fetch = originalFetch;
    dom.window.close();
  }
});
