import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { JSDOM } from "jsdom";
import { api, maskTokenForDisplay, type ApiToken, type ApiTokenCreated } from "./api";

function installDom() {
  const dom = new JSDOM("<!doctype html><div id='root'></div>", {
    url: "http://127.0.0.1/settings/tokens",
    pretendToBeVisual: true,
  });
  const globals: Record<string, unknown> = {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    Event: dom.window.Event,
    MouseEvent: dom.window.MouseEvent,
    localStorage: dom.window.localStorage,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(Object.keys(globals).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  for (const [k, v] of Object.entries(globals)) {
    Object.defineProperty(globalThis, k, { value: v, writable: true, configurable: true });
  }
  return {
    dom,
    restore() {
      dom.window.close();
      for (const [k, desc] of previous) {
        if (desc) Object.defineProperty(globalThis, k, desc);
        else Reflect.deleteProperty(globalThis, k);
      }
    },
  };
}

function setInputValue(el: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")!.set!;
  setter.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

test("#1609 consecutive token create and rotate reset reveal state and 30s auto-remask timer without inheriting prior mask", async () => {
  const env = installDom();
  const { createRoot } = await import("react-dom/client");
  const { AuthProvider } = await import("./auth");
  const { ConfirmDialogProvider } = await import("./components/ConfirmDialog");
  const { TokensPanel } = await import("./TokensPanel");

  const origApi = { ...api };
  const origWinSetInterval = env.dom.window.setInterval;
  const origWinClearInterval = env.dom.window.clearInterval;
  const origDateNow = Date.now;
  let fakeNow = origDateNow();
  Date.now = () => fakeNow;
  const activeTimers = new Map<number, { fn: () => void; ms: number }>();
  let nextTimerId = 1;
  env.dom.window.setInterval = ((fn: () => void, ms?: number) => {
    const id = nextTimerId++;
    activeTimers.set(id, { fn, ms: ms ?? 0 });
    return id as unknown as number;
  }) as unknown as typeof env.dom.window.setInterval;
  env.dom.window.clearInterval = ((id: number) => {
    activeTimers.delete(id);
  }) as unknown as typeof env.dom.window.clearInterval;

  // Pure synthetic tokens — never reads or logs real credentials.
  const synth1 = "deepsonar_synth_1111aaaa_firstSyntheticSecretValue";
  const synth2 = "deepsonar_synth_2222bbbb_secondSyntheticSecretValue";
  const synth3 = "deepsonar_synth_3333cccc_rotatedSyntheticSecretValue";

  const tokenList: ApiToken[] = [];
  let createCalls = 0;

  Object.assign(api, {
    authStatus: async () => ({
      auth_required: false,
      has_users: true,
      bootstrap_available: false,
      default_admin_credentials_active: false,
      session_ttl_days: 7,
    }),
    authMe: async () => ({
      auth_required: false,
      authenticated: true,
      user: null,
      actor: { type: "internal", name: "admin", role: "admin", scopes: ["admin"] },
    }),
    projects: async () => [],
    tokens: async () => [...tokenList],
    createToken: async (input: { name: string; scopes: string[]; project_id: string | null }): Promise<ApiTokenCreated> => {
      createCalls += 1;
      const secret = createCalls === 1 ? synth1 : synth2;
      const row: ApiToken = {
        id: `tok-${createCalls}`,
        name: input.name,
        token_prefix: createCalls === 1 ? "1111aaaa" : "2222bbbb",
        scopes: input.scopes,
        project_id: input.project_id,
        subject_type: "service",
        subject_id: null,
        expires_at: null,
        last_used_at: null,
        last_ip: null,
        revoked_at: null,
        created_by: "admin",
        created_at: "2026-12-14T00:00:00.000Z",
      };
      tokenList.push(row);
      return { ...row, token: secret };
    },
    rotateToken: async (id: string): Promise<ApiTokenCreated> => {
      const row: ApiToken = {
        id: "tok-rotated",
        name: "rotated-ci",
        token_prefix: "3333cccc",
        scopes: ["projects:read"],
        project_id: null,
        subject_type: "service",
        subject_id: null,
        expires_at: null,
        last_used_at: null,
        last_ip: null,
        revoked_at: null,
        created_by: "admin",
        created_at: "2026-12-14T00:01:00.000Z",
      };
      tokenList.push(row);
      return { ...row, token: synth3, rotated_from: id };
    },
  });

  const doc = env.dom.window.document;
  const root = createRoot(doc.getElementById("root")!);
  const flush = async () => { await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };
  const tickSeconds = async (count: number) => {
    for (let i = 0; i < count; i += 1) {
      fakeNow += 1000;
      await act(async () => {
        for (const timer of [...activeTimers.values()]) {
          if (timer.ms === 1000) timer.fn();
        }
      });
    }
  };

  try {
    await act(async () => {
      root.render(
        createElement(
          AuthProvider,
          null,
          createElement(ConfirmDialogProvider, null, createElement(TokensPanel)),
        ),
      );
    });
    await flush();

    const nameInput = () => doc.querySelector<HTMLInputElement>('input[placeholder*="ci-automation"]')!;
    const createBtn = () => [...doc.querySelectorAll("button")].find((b) => (b.textContent ?? "").trim() === "创建")!;
    const secretCode = () => doc.querySelector<HTMLElement>(".ds-secret-code")!;
    const secretMeta = () => doc.querySelector<HTMLElement>(".ds-secret-meta");

    // 1. Create synthetic token 1 -> revealed by default with 30s countdown.
    await act(async () => { setInputValue(nameInput(), "synth-one"); });
    await act(async () => { createBtn().click(); });
    await flush();
    assert.equal(secretCode().textContent, synth1, "token 1 must start revealed");
    assert.match(secretMeta()?.textContent ?? "", /30 秒后自动回遮/);

    // 2. Manually mask token 1 -> masked and countdown hidden.
    const maskBtn = doc.querySelector<HTMLButtonElement>('button[aria-label="立即遮罩密钥"]')!;
    assert.ok(maskBtn);
    await act(async () => { maskBtn.click(); });
    assert.equal(secretCode().textContent, maskTokenForDisplay(synth1));
    assert.equal(secretMeta(), null);

    // 3. Without closing result card, create synthetic token 2 -> MUST start revealed with fresh 30s timer!
    await act(async () => { setInputValue(nameInput(), "synth-two"); });
    await act(async () => { createBtn().click(); });
    await flush();
    assert.equal(secretCode().textContent, synth2, "token 2 must start revealed and not inherit manual mask from token 1");
    assert.match(secretMeta()?.textContent ?? "", /30 秒后自动回遮/);

    // 4. Advance 30s -> token 2 auto-remasks independently.
    await tickSeconds(30);
    assert.equal(secretCode().textContent, maskTokenForDisplay(synth2), "token 2 must auto-remask after 30s");
    assert.equal(secretMeta(), null);

    // 5. Without closing result card, rotate a token -> rotated token 3 MUST start revealed with fresh 30s timer!
    const rotateBtn = doc.querySelector<HTMLButtonElement>('button[title*="轮换"]')!;
    assert.ok(rotateBtn, "rotate button must render");
    await act(async () => { rotateBtn.click(); });
    await flush();
    const unlockBtn = [...doc.querySelectorAll("button")].find((b) => (b.textContent ?? "").includes("步骤 1：解锁"))!;
    assert.ok(unlockBtn, "two-step unlock button must render");
    await act(async () => { unlockBtn.click(); });
    const confirmRotateBtn = [...doc.querySelectorAll("button")].find((b) => (b.textContent ?? "").includes("步骤 2：轮换 Token"))!;
    assert.ok(confirmRotateBtn);
    await act(async () => { confirmRotateBtn.click(); });
    await flush();
    assert.equal(secretCode().textContent, synth3, "rotated token 3 must start revealed and not inherit timeout mask from token 2");
    assert.match(secretMeta()?.textContent ?? "", /30 秒后自动回遮/);

    // Ensure no DOM attribute exposes plaintext secret as an identifier.
    for (const el of doc.querySelectorAll("*")) {
      for (const attr of [...el.attributes]) {
        assert.equal(attr.value.includes(synth3), false, `attribute ${attr.name} must not expose plaintext token`);
      }
    }

    // 6. Advance 30s -> rotated token 3 auto-remasks on its own timer.
    await tickSeconds(30);
    assert.equal(secretCode().textContent, maskTokenForDisplay(synth3), "rotated token 3 must auto-remask after 30s");
    assert.equal(secretMeta(), null);
  } finally {
    Date.now = origDateNow;
    env.dom.window.setInterval = origWinSetInterval;
    env.dom.window.clearInterval = origWinClearInterval;
    Object.assign(api, origApi);
    await act(async () => root.unmount());
    env.restore();
  }
});
