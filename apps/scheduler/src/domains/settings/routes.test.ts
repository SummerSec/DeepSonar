import assert from "node:assert/strict";
import test from "node:test";
import Fastify from "fastify";
import { ProjectKnowledgeRetirementResponse, SettingsPatchBody, StoredProjectConfig } from "../../settings-validation.js";
import { projectJobQuotaPatchExceedsGlobal, registerSettingsRoutes } from "./routes.js";

test("#674 项目镜像策略 PATCH 被拒绝", async () => {
  const app = Fastify({ logger: false });
  registerSettingsRoutes(app);

  const response = await app.inject({
    method: "PATCH",
    url: "/projects/11111111-1111-4111-8111-111111111111/settings",
    payload: { image_strategy: "inherit_global" },
  });

  assert.equal(response.statusCode, 400);
  const body = response.json<{ error: string; code?: string }>();
  assert.match(body.error, /项目级镜像策略已移除/);
  assert.equal(body.code, "project_image_policy_removed");
  await app.close();
});

test("项目并发配额 PATCH 拒绝非法值与全局键", async () => {
  const app = Fastify({ logger: false });
  registerSettingsRoutes(app);

  const globalKey = await app.inject({
    method: "PATCH",
    url: "/projects/11111111-1111-4111-8111-111111111111/settings",
    payload: { rules: { maxJobsPerProject: 2 } },
  });
  assert.equal(globalKey.statusCode, 400);

  const invalidQuota = await app.inject({
    method: "PATCH",
    url: "/projects/11111111-1111-4111-8111-111111111111/settings",
    payload: { rules: { maxConcurrentJobs: -1 } },
  });
  assert.equal(invalidQuota.statusCode, 400);

  const globalEndpoint = await app.inject({
    method: "PATCH",
    url: "/global-settings",
    payload: { rules: { maxConcurrentJobs: 2 } },
  });
  assert.equal(globalEndpoint.statusCode, 400);
  await app.close();
});

test("运行时护栏 PATCH 拒绝非法值，项目不能写 provisionTimeoutSec", async () => {
  const app = Fastify({ logger: false });
  registerSettingsRoutes(app);

  const stall = await app.inject({
    method: "PATCH",
    url: "/global-settings",
    payload: { rules: { stallSec: -1 } },
  });
  assert.equal(stall.statusCode, 400);

  const requests = await app.inject({
    method: "PATCH",
    url: "/global-settings",
    payload: { rules: { jobTokenMaxRequests: 1_000_001 } },
  });
  assert.equal(requests.statusCode, 400);

  const projectProvision = await app.inject({
    method: "PATCH",
    url: "/projects/11111111-1111-4111-8111-111111111111/settings",
    payload: { rules: { provisionTimeoutSec: 400 } },
  });
  assert.equal(projectProvision.statusCode, 400);
  assert.equal(projectProvision.json().error_code, "invalid_payload");

  const noProgress = await app.inject({
    method: "PATCH",
    url: "/global-settings",
    payload: { rules: { maxNoProgressRounds: 9 } },
  });
  assert.equal(noProgress.statusCode, 400);

  const hubRounds = await app.inject({
    method: "PATCH",
    url: "/global-settings",
    payload: { rules: { maxHubRounds: -1 } },
  });
  assert.equal(hubRounds.statusCode, 400);

  const shellTimeoutLow = await app.inject({
    method: "PATCH",
    url: "/global-settings",
    payload: { rules: { shellCommandTimeoutSec: 5 } },
  });
  assert.equal(shellTimeoutLow.statusCode, 400);

  const projectShellTimeoutHigh = await app.inject({
    method: "PATCH",
    url: "/projects/11111111-1111-4111-8111-111111111111/settings",
    payload: { rules: { shellCommandTimeoutSec: 10_801 } },
  });
  assert.equal(projectShellTimeoutHigh.statusCode, 400);
  await app.close();
});

test("全局规则 PATCH 拒绝把 finding_protocol 写进 rules", async () => {
  const app = Fastify({ logger: false });
  registerSettingsRoutes(app);

  const nested = await app.inject({
    method: "PATCH",
    url: "/global-settings",
    payload: { rules: { finding_protocol: { mode: "hybrid" } } },
  });
  assert.equal(nested.statusCode, 400);
  assert.equal(nested.json().error_code, "invalid_payload");

  const leftoverMode = await app.inject({
    method: "PATCH",
    url: "/global-settings",
    payload: { finding_protocol: { mode: "agent_choice" } },
  });
  assert.equal(leftoverMode.statusCode, 400);
  await app.close();
});

test("全局规则 PATCH 拒绝已删除的验证别名", async () => {
  const app = Fastify({ logger: false });
  registerSettingsRoutes(app);

  const leftover = await app.inject({
    method: "PATCH",
    url: "/global-settings",
    payload: { rules: { autoVerifySeverities: ["info"], minVerifySeverity: "high" } },
  });
  assert.equal(leftover.statusCode, 400);
  assert.equal(leftover.json().error_code, "invalid_payload");
  await app.close();
});

test("全局上限降低后允许原项目配额随其他规则保存", () => {
  assert.equal(projectJobQuotaPatchExceedsGlobal(undefined, 1000, null), false);
  assert.equal(projectJobQuotaPatchExceedsGlobal(4, 4, 2), false);
  assert.equal(projectJobQuotaPatchExceedsGlobal(4, 5, 2), true);
  assert.equal(projectJobQuotaPatchExceedsGlobal(undefined, 4, 2), true);
  assert.equal(projectJobQuotaPatchExceedsGlobal(4, null, 2), false);
});

test("全局三项并发拒绝零、小数和越界值并指出字段", async () => {
  const app = Fastify({ logger: false });
  registerSettingsRoutes(app);
  try {
    for (const key of ["maxGlobalJobs", "maxJobsPerProject", "maxConcurrentProvisioning"]) {
      for (const value of [0, -1, 1.5, 1001, "3"]) {
        const response = await app.inject({ method: "PATCH", url: "/global-settings", payload: { rules: { [key]: value } } });
        assert.equal(response.statusCode, 400, response.body);
        assert.deepEqual(response.json().issues, [{ path: `rules.${key}`, code: "custom" }], response.body);
      }
    }
  } finally { await app.close(); }
});

test("#2086 项目知识下架覆盖区分缺省、清空与阈值边界", () => {
  assert.deepEqual(SettingsPatchBody.parse({}), {});
  const stored = { knowledge_retirement: { knowledge_retirement_idle_days: 10 } };
  assert.deepEqual(StoredProjectConfig.parse(stored), stored);
  assert.equal(SettingsPatchBody.safeParse(stored).success, false, "受管入口只接受短名");
  const mixed = { knowledge_retirement: { idle_days: 30, knowledge_retirement_idle_days: null } };
  assert.deepEqual(StoredProjectConfig.parse(mixed), mixed);
  for (const idle_days of [0, "30", 3651]) {
    assert.equal(StoredProjectConfig.safeParse({ knowledge_retirement: { idle_days } }).success, false);
  }
  for (const knowledge_retirement of [
    null, {}, { idle_days: null, negative_tasks: null, enabled_at: null },
    { idle_days: 1, negative_tasks: 1000 },
    { idle_days: 3650, negative_tasks: 1, enabled_at: "2026-01-01T00:00:00.000Z" },
  ]) {
    const body = { knowledge_retirement };
    assert.deepEqual(SettingsPatchBody.parse(body), body);
    assert.equal(StoredProjectConfig.safeParse(body).success, knowledge_retirement !== null);
    assert.equal(ProjectKnowledgeRetirementResponse.safeParse(knowledge_retirement).success,
      !Object.values(knowledge_retirement ?? {}).includes(null));
  }
});

test("#2086 项目设置拒绝非法知识下架覆盖和错放在 rules 的覆盖", async () => {
  const app = Fastify({ logger: false });
  registerSettingsRoutes(app);
  try {
    const invalid = [
      [], false, "30", { idle_days: 0 }, { idle_days: 3651 }, { idle_days: 1.5 }, { idle_days: "30" },
      { negative_tasks: 0 }, { negative_tasks: 1001 }, { negative_tasks: 2.5 },
      { enabled_at: "2026-02-30T00:00:00.000Z" }, { enabled_at: "2099-01-01T00:00:00.000Z" },
      { grace_days: null }, { knowledge_retirement_grace_days: 1 }, { idle_days: 1, extra: true },
    ];
    for (const payload of [
      ...invalid.map((knowledge_retirement) => ({ knowledge_retirement })),
      { rules: { knowledge_retirement: { idle_days: 1 } } },
    ]) {
      const res = await app.inject({
        method: "PATCH", url: "/projects/11111111-1111-4111-8111-111111111111/settings", payload,
      });
      assert.equal(res.statusCode, 400, JSON.stringify(payload));
    }
  } finally {
    await app.close();
  }
});

test("#1321 项目 rules 拒绝全局知识下架键，全局设置拒绝非法阈值", async () => {
  const app = Fastify({ logger: false });
  registerSettingsRoutes(app);
  try {
    for (const key of [
      "knowledge_retirement_enabled_at",
      "knowledge_retirement_negative_tasks",
      "knowledge_retirement_idle_days",
      "knowledge_retirement_grace_days",
    ]) {
      const value = key === "knowledge_retirement_enabled_at" ? "2026-01-01T00:00:00.000Z" : 10;
      const proj = await app.inject({
        method: "PATCH",
        url: "/projects/11111111-1111-4111-8111-111111111111/settings",
        payload: { rules: { [key]: value } },
      });
      assert.equal(proj.statusCode, 400, `${key} 禁止写在项目 rules: ${proj.body}`);
    }
    for (const bad of [
      { knowledge_retirement_enabled_at: "not-a-date" },
      { knowledge_retirement_enabled_at: "2099-01-01T00:00:00.000Z" },
      { knowledge_retirement_enabled_at: "2026-02-30T00:00:00.000Z" },
      { knowledge_retirement_negative_tasks: 0 },
      { knowledge_retirement_negative_tasks: 1001 },
      { knowledge_retirement_negative_tasks: 2.5 },
      { knowledge_retirement_idle_days: 0 },
      { knowledge_retirement_idle_days: 3651 },
      { knowledge_retirement_grace_days: 0 },
      { knowledge_retirement_grace_days: 366 },
      { traffic_audit_retention_days: 0 },
      { traffic_audit_retention_days: -7 },
      { traffic_audit_retention_days: 3651 },
      { traffic_audit_retention_days: 14.5 },
      { traffic_audit_retention_days: "30" },
    ]) {
      const res = await app.inject({ method: "PATCH", url: "/global-settings", payload: { rules: bad } });
      assert.equal(res.statusCode, 400, `非法全局配置应被拒绝: ${JSON.stringify(bad)} -> ${res.body}`);
    }
    const projTrafficRet = await app.inject({
      method: "PATCH",
      url: "/projects/11111111-1111-4111-8111-111111111111/settings",
      payload: { rules: { traffic_audit_retention_days: 15 } },
    });
    assert.equal(projTrafficRet.statusCode, 400, `traffic_audit_retention_days 禁止写在项目设置: ${projTrafficRet.body}`);
  } finally { await app.close(); }
});
