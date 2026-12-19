import assert from "node:assert/strict";
import test from "node:test";
import {
  aggregateSurfaceTrafficRecords,
  classifySurfaceStatusCode,
  normalizeSurfaceHttpMethod,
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

test("aggregateSurfaceTrafficRecords 仅输出已确认公开模板路径，未知路径含普通与编码短标记绝不回显且仅计粗粒度合计", () => {
  const result = aggregateSurfaceTrafficRecords(
    [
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
        path_query: "/api/orders/mk-order-ref?api_key=leak_2",
        status_code: 403,
        observed_at: "2026-12-18T10:05:00.000Z",
      },
      // 未知路径：含无敏感意义的合成短标记（普通形式与百分号编码形式）
      {
        traffic_class: "target",
        target_host: "app.local",
        method: "GET",
        path_query: "/unknown/mk-plain-7a/profile",
        status_code: 200,
        observed_at: "2026-12-18T10:06:00.000Z",
      },
      {
        traffic_class: "target",
        target_host: "app.local",
        method: "GET",
        path_query: "/unknown/mk%2Denc%2D9b/profile",
        status_code: 404,
        observed_at: "2026-12-18T10:06:30.000Z",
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
        path_query: "/api/orders/999",
        status_code: 500,
        observed_at: "2026-12-18T10:07:00.000Z",
      },
    ],
    { knownTemplatePaths: ["GET /api/orders/{id}"] },
  );

  assert.equal(result.total_paths, 1);
  assert.equal(result.total_observations, 4);
  assert.equal(result.matched_observations, 2);
  assert.equal(result.unmatched_observations, 2);
  assert.equal(result.unmatched_summary.observation_count, 2);
  assert.deepEqual(result.unmatched_summary.methods, ["GET"]);
  assert.deepEqual(result.unmatched_summary.status_classes, ["2xx", "4xx"]);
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
  // 响应中严禁回显 query、非 target、未命中模板路径与普通/编码合成短标记
  assert.doesNotMatch(
    JSON.stringify(result),
    /leak_1|leak_2|llm\.local|mk-order-ref|mk-plain-7a|mk-enc-9b|mk%2Denc%2D9b|unknown/i,
  );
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
  const limited = aggregateSurfaceTrafficRecords(rows, { limit: 1, knownTemplatePaths: ["/a", "/b"] });
  assert.equal(limited.truncated, true);
  assert.equal(limited.total_paths, 2);
  assert.equal(limited.items.length, 1);
  assert.equal(limited.items[0]?.normalized_path, "/b");
});

test("normalizeSurfaceHttpMethod 与 aggregateSurfaceTrafficRecords 仅放行固定方法枚举，未知方法合并为 OTHER 不回显", () => {
  assert.equal(normalizeSurfaceHttpMethod("get"), "GET");
  assert.equal(normalizeSurfaceHttpMethod("OPTIONS"), "OPTIONS");
  assert.equal(normalizeSurfaceHttpMethod("MKMETH7A"), "OTHER");
  assert.equal(normalizeSurfaceHttpMethod("X_CUSTOM_9B"), "OTHER");
  assert.equal(normalizeSurfaceHttpMethod("   "), null);

  // 无公开模板来源时（knownTemplatePaths 为空），不展开任何路径且未知方法一律合并为 OTHER
  const agg = aggregateSurfaceTrafficRecords(
    [
      {
        traffic_class: "target",
        target_host: "app.local",
        method: "MKMETH7A",
        path_query: "/private/mk-cov-7a/item",
        status_code: 200,
        observed_at: "2026-12-18T11:00:00.000Z",
      },
      {
        traffic_class: "target",
        target_host: "app.local",
        method: "GET",
        path_query: "/private/mk%2Dcov%2D9b/item",
        status_code: 403,
        observed_at: "2026-12-18T11:01:00.000Z",
      },
    ],
    { knownTemplatePaths: [] },
  );
  assert.equal(agg.total_paths, 0);
  assert.deepEqual(agg.items, []);
  assert.equal(agg.total_observations, 2);
  assert.equal(agg.matched_observations, 0);
  assert.equal(agg.unmatched_observations, 2);
  assert.deepEqual(agg.unmatched_summary.methods, ["GET", "OTHER"]);
  assert.doesNotMatch(JSON.stringify(agg), /MKMETH7A|X_CUSTOM_9B|mk-cov-7a|mk-cov-9b|mk%2Dcov%2D9b|private/i);
});
