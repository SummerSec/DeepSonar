import assert from "node:assert/strict";
import test from "node:test";
import {
  aggregateSurfaceTrafficRecords,
  classifySurfaceStatusCode,
  normalizeSurfaceTrafficPath,
  sanitizeSurfaceHost,
} from "./surface-projection.js";

test("sanitizeSurfaceHost 剥离协议、userinfo、路径、query 与 fragment", () => {
  assert.equal(sanitizeSurfaceHost("https://admin:s3cr3t@API.Example.local:8443/v1?token=xyz#top"), "api.example.local:8443");
  assert.equal(sanitizeSurfaceHost("user:pass@internal.svc"), "internal.svc");
  assert.equal(sanitizeSurfaceHost("  \u0000app.local  "), "app.local");
  assert.equal(sanitizeSurfaceHost(null), "");
});

test("normalizeSurfaceTrafficPath 剥离 query、fragment、userinfo、矩阵令牌并归一化动态段", () => {
  const jwt = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature";
  const cases: Array<[string, string | undefined, string, string]> = [
    ["/api/orders/12345?token=secret-abc&session=999#frag", "api.local", "api.local", "/api/orders/{id}"],
    ["/api/users/550e8400-e29b-41d4-a716-446655440000/profile?code=1", "api.local", "api.local", "/api/users/{id}/profile"],
    ["/api/files/0123456789abcdef0123456789abcdef/download", "api.local", "api.local", "/api/files/{id}/download"],
    [`/auth/callback/${jwt}?next=/admin`, "api.local", "api.local", "/auth/callback/{id}"],
    ["/login;jsessionid=TOPSECRET123/verify", "api.local", "api.local", "/login/verify"],
    ["https://alice:pw123@shop.local/v2/items/sk_live_abcdefgh123456?key=1", undefined, "shop.local", "/v2/items/{id}"],
    ["//bob:pw@cdn.local/assets/aB1cD2eF3gH4iJ5kL6mN7oP8/info", undefined, "cdn.local", "/assets/{id}/info"],
    // 常规英文短横线路径不得误归一化为 {id}
    ["/api/update-user-profile-settings", "api.local", "api.local", "/api/update-user-profile-settings"],
  ];

  for (const [raw, fallbackHost, expectedHost, expectedPath] of cases) {
    const out = normalizeSurfaceTrafficPath(raw, fallbackHost);
    assert.equal(out.host, expectedHost, raw);
    assert.equal(out.normalizedPath, expectedPath, raw);
    assert.doesNotMatch(out.normalizedPath, /secret|TOPSECRET|pw123|eyJhbGci|sk_live|token=|jsessionid/i);
  }
});

test("aggregateSurfaceTrafficRecords 仅聚合未软删除的 target 流量并保持零原文泄漏", () => {
  const result = aggregateSurfaceTrafficRecords([
    {
      traffic_class: "target",
      target_host: "app.local",
      method: "get",
      path_query: "/api/orders/1001?api_key=leak_1",
      status_code: 200,
      observed_at: "2026-12-18T10:00:00.000Z",
    },
    {
      traffic_class: "target",
      target_host: "app.local",
      method: "POST",
      path_query: "/api/orders/2002?api_key=leak_2",
      status_code: 403,
      observed_at: "2026-12-18T10:05:00.000Z",
    },
    // 非 target（LLM/平台）记录必须被过滤
    {
      traffic_class: "llm",
      target_host: "llm.local",
      method: "POST",
      path_query: "/v1/responses?secret=llm",
      status_code: 200,
      observed_at: "2026-12-18T10:06:00.000Z",
    },
    // 已软删除记录必须被过滤
    {
      traffic_class: "target",
      deleted_at: "2026-12-18T10:07:00.000Z",
      target_host: "app.local",
      method: "DELETE",
      path_query: "/api/admin/drop",
      status_code: 500,
      observed_at: "2026-12-18T10:07:00.000Z",
    },
  ]);

  assert.equal(result.total_paths, 1);
  assert.equal(result.total_observations, 2);
  assert.equal(result.truncated, false);
  assert.equal(result.items.length, 1);
  const item = result.items[0]!;
  assert.equal(item.host, "app.local");
  assert.equal(item.normalized_path, "/api/orders/{id}");
  assert.equal(item.observation_count, 2);
  assert.deepEqual(item.methods, ["GET", "POST"]);
  assert.deepEqual(item.status_classes, ["2xx", "4xx"]);
  assert.deepEqual(item.status_counts, { "2xx": 1, "4xx": 1 });
  assert.equal(item.last_observed_at, "2026-12-18T10:05:00.000Z");
  assert.doesNotMatch(JSON.stringify(result), /leak_1|leak_2|llm\.local|\/api\/admin\/drop/);
});

test("aggregateSurfaceTrafficRecords 尊重 limit 截断并正确分类状态码", () => {
  assert.equal(classifySurfaceStatusCode(101), "1xx");
  assert.equal(classifySurfaceStatusCode(204), "2xx");
  assert.equal(classifySurfaceStatusCode(302), "3xx");
  assert.equal(classifySurfaceStatusCode(404), "4xx");
  assert.equal(classifySurfaceStatusCode(503), "5xx");
  assert.equal(classifySurfaceStatusCode(null), "other");

  const rows = [
    { traffic_class: "target", target_host: "app.local", method: "GET", path_query: "/a", status_code: 200 },
    { traffic_class: "target", target_host: "app.local", method: "GET", path_query: "/b", status_code: 200 },
    { traffic_class: "target", target_host: "app.local", method: "GET", path_query: "/b", status_code: 200 },
  ];
  const limited = aggregateSurfaceTrafficRecords(rows, { limit: 1 });
  assert.equal(limited.truncated, true);
  assert.equal(limited.total_paths, 2);
  assert.equal(limited.items.length, 1);
  assert.equal(limited.items[0]?.normalized_path, "/b");
});
