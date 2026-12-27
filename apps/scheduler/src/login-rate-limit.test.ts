import assert from "node:assert/strict";
import test from "node:test";

import {
  evaluateLoginRateLimitWindow,
  LOGIN_IDENTITY_ATTEMPT_LIMIT,
  LOGIN_IP_ATTEMPT_LIMIT,
  LOGIN_RATE_LIMIT_WINDOW_MS,
  LoginRateLimitError,
  loginIdentityKey,
  loginRateLimitKey,
} from "./login-rate-limit.js";

test("login rate-limit keys normalize username, IP, and identity pairs", () => {
  assert.equal(loginRateLimitKey("ip", "  2001:DB8::1  "), "2001:db8::1");
  assert.equal(loginRateLimitKey("ip", ""), "-");
  assert.equal(loginIdentityKey("  Admin ", "  203.0.113.9  "), "admin|203.0.113.9");
  assert.equal(loginIdentityKey("ADMIN", "203.0.113.9"), "admin|203.0.113.9");
  assert.notEqual(loginIdentityKey("admin", "1.1.1.1"), loginIdentityKey("admin", "2.2.2.2"));
  assert.equal(loginIdentityKey("   ", ""), "-|-");
  assert.ok(loginIdentityKey("a".repeat(200), "b".repeat(200)).length <= 128);
});

test("window starts at first attempt and rejects the 6th in-window", () => {
  const now = new Date("2026-08-16T12:00:00.000Z");
  const first = evaluateLoginRateLimitWindow(null, 0, now, LOGIN_IDENTITY_ATTEMPT_LIMIT);
  assert.equal(first.limited, false);
  assert.equal(first.count, 0);

  const fifth = evaluateLoginRateLimitWindow(now, 5, now, LOGIN_IDENTITY_ATTEMPT_LIMIT);
  assert.equal(fifth.limited, true);
  assert.equal(fifth.count, 5);
  assert.equal(fifth.retryAfterSec, 300);

  const midWindow = new Date(now.getTime() + 60_000);
  const stillLocked = evaluateLoginRateLimitWindow(now, 5, midWindow, LOGIN_IDENTITY_ATTEMPT_LIMIT);
  assert.equal(stillLocked.limited, true);
  assert.equal(stillLocked.retryAfterSec, 240);

  const under = evaluateLoginRateLimitWindow(now, 4, midWindow, LOGIN_IDENTITY_ATTEMPT_LIMIT);
  assert.equal(under.limited, false);
});

test("expired window resets so attempts work again", () => {
  const started = new Date("2026-08-16T12:00:00.000Z");
  const after = new Date(started.getTime() + LOGIN_RATE_LIMIT_WINDOW_MS);
  const reset = evaluateLoginRateLimitWindow(started, 5, after, LOGIN_IDENTITY_ATTEMPT_LIMIT);
  assert.equal(reset.limited, false);
  assert.equal(reset.count, 0);
  assert.equal(reset.windowStartedAt.getTime(), after.getTime());
});

test("LOGIN_RATE_LIMITED is a stable machine-readable error", () => {
  const error = new LoginRateLimitError(12.2);
  assert.equal(error.code, "LOGIN_RATE_LIMITED");
  assert.equal(error.retryAfterSec, 13);
  assert.equal(error.message, "登录尝试过于频繁，请稍后再试");
  assert.equal(new LoginRateLimitError(0).retryAfterSec, 1);
});

test("change-password and change-username routes apply consumeLoginAttempt before verifyPassword", async () => {
  const { readFileSync } = await import("node:fs");
  const source = readFileSync(new URL("./domains/auth/routes.ts", import.meta.url), "utf8");
  for (const route of ["/auth/login", "/auth/change-password", "/auth/change-username"]) {
    const start = source.indexOf(`rateLimitedAuth.post("${route}"`);
    assert.ok(start >= 0, `missing rateLimitedAuth route ${route}`);
    const end = source.indexOf("\n    });", start);
    assert.ok(end > start, `missing end of route ${route}`);
    const body = source.slice(start, end);
    assert.match(body, /config:\s*\{\s*rateLimit:/u, `${route} must declare inline config.rateLimit`);
    if (route !== "/auth/login") {
      const limitIdx = body.indexOf("consumeLoginAttempt({ username: `acct:${req.actor.id}`, ip: req.ip })");
      const verifyIdx = body.indexOf("verifyPassword(");
      assert.ok(limitIdx > 0 && verifyIdx > limitIdx, `${route} must rate-limit with isolated acct: bucket before verifyPassword`);
      assert.match(body, /\.code\(429\)/u, `${route} must return 429 when rate-limited`);
      assert.match(body, /\.header\("retry-after", String\(rateLimit\.retryAfterSec\)\)/u, `${route} must emit retry-after`);
    }
  }
});

test("@fastify/rate-limit enforces per-route 429 on /auth/change-password and leaves /auth/status unlimited", async () => {
  const Fastify = (await import("fastify")).default;
  const { registerAuthRoutes } = await import("./domains/auth/routes.js");
  const app = Fastify({ logger: false });
  const routeConfigs = new Map<string, unknown>();
  app.addHook("onRoute", (route) => {
    const methods = Array.isArray(route.method) ? route.method : [route.method];
    for (const method of methods) routeConfigs.set(`${String(method).toUpperCase()} ${route.url}`, route.config);
  });
  registerAuthRoutes(app);
  await app.ready();
  try {
    const statusConfig = routeConfigs.get("GET /auth/status") as { rateLimit?: unknown } | undefined;
    assert.equal(statusConfig?.rateLimit, undefined, "/auth/status must remain exempt from global rate limit");
    for (let i = 0; i < LOGIN_IP_ATTEMPT_LIMIT; i += 1) {
      const res = await app.inject({ method: "POST", url: "/auth/change-password", payload: {} });
      assert.equal(res.statusCode, 403, `attempt ${i + 1} should reach handler auth check`);
    }
    const limited = await app.inject({ method: "POST", url: "/auth/change-password", payload: {} });
    assert.equal(limited.statusCode, 429);
    assert.ok(Number(limited.headers["retry-after"]) >= 1, "429 response must include retry-after header");
    assert.equal(limited.json().error_code, "LOGIN_RATE_LIMITED");
  } finally {
    await app.close();
  }
});

test("registerRoutes wires @fastify/rate-limit across domains without decorator collisions", async () => {
  const Fastify = (await import("fastify")).default;
  const websocket = (await import("@fastify/websocket")).default;
  const { registerRoutes } = await import("./routes.js");
  const app = Fastify({ logger: false });
  await app.register(websocket);
  registerRoutes(app);
  await app.ready();
  try {
    const gatewayRes = await app.inject({ method: "POST", url: "/gateway/v1/messages", payload: {} });
    assert.equal(gatewayRes.statusCode, 401);
    assert.ok(Number(gatewayRes.headers["x-ratelimit-limit"]) >= 1_000, "gateway route must emit generous rate-limit header");
  } finally {
    await app.close();
  }
});
