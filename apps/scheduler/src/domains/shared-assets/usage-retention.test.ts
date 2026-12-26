import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { buildOpenApiDocument } from "../../openapi.js";
import {
  ACTIVE_JOB_STATUSES_FOR_RETENTION,
  buildSharedAssetUsageSummary,
  DEFAULT_SHARED_ASSET_RETENTION_DAYS,
  DEFAULT_SHARED_ASSET_RETENTION_ENABLED,
  evaluateSharedAssetRetention,
  startSharedAssetRetentionCleanup,
} from "./usage-retention.js";

const DAY = 86_400_000;
const NOW = new Date("2026-12-24T12:00:00Z");

test("#1807 使用统计严格区分候选、服务端访问成功、失败/不可预览与交付引用，无记录不得等价于无价值", () => {
  const candidateOnly = buildSharedAssetUsageSummary({
    candidate_count: 12,
    delivered_count: 0,
    cited_count: 0,
    preview_ok_count: 0,
    download_ok_count: 0,
    access_failed_count: 3,
    last_used_at: null,
    last_accessed_at: null,
  });
  assert.equal(candidateOnly.observation_state, "no_recorded_usage");
  assert.equal(candidateOnly.candidate_count, 12);
  assert.equal(candidateOnly.access_failed_count, 3);
  assert.equal(candidateOnly.last_used_at, null);
  assert.equal(candidateOnly.last_accessed_at, null);

  const serverAccessOnly = buildSharedAssetUsageSummary({
    candidate_count: 2,
    delivered_count: 0,
    cited_count: 0,
    preview_ok_count: 1,
    download_ok_count: 2,
    access_failed_count: 1,
    last_used_at: null,
    last_accessed_at: new Date("2026-12-20T08:00:00Z"),
  });
  assert.equal(serverAccessOnly.observation_state, "observed");
  assert.equal(serverAccessOnly.last_used_at, null, "服务端预览/下载记录不能冒充作业交付或报告引用");
  assert.equal(serverAccessOnly.last_accessed_at, "2026-12-20T08:00:00.000Z");

  const deliveredAndCited = buildSharedAssetUsageSummary({
    candidate_count: 5,
    delivered_count: 1,
    cited_count: 2,
    preview_ok_count: 0,
    download_ok_count: 0,
    access_failed_count: 0,
    last_used_at: new Date("2026-12-23T09:30:00Z"),
    last_accessed_at: null,
  });
  assert.equal(deliveredAndCited.observation_state, "observed");
  assert.equal(deliveredAndCited.last_used_at, "2026-12-23T09:30:00.000Z");
});

test("#1807 保留策略默认开启 90 天且支持显式关闭，双版本保护成立：旧版 v1 未使用不会触发整项资产归档", () => {
  assert.equal(DEFAULT_SHARED_ASSET_RETENTION_ENABLED, true);
  assert.equal(DEFAULT_SHARED_ASSET_RETENTION_DAYS, 90);

  const emptyFacts = {
    deliveredCount: 0,
    citedCount: 0,
    messageAttachmentCount: 0,
    activeJobCandidateCount: 0,
    lastOkAccessAt: null,
  };

  // 默认 90 天策略：89 天未到期受保护，91 天且无使用记录进入可恢复归档
  const withinDefault = evaluateSharedAssetRetention({
    scopeType: "project",
    status: "active",
    policy: {
      retention_enabled: DEFAULT_SHARED_ASSET_RETENTION_ENABLED,
      retention_days: DEFAULT_SHARED_ASSET_RETENTION_DAYS,
    },
    latestVersionCreatedAt: new Date(NOW.getTime() - 89 * DAY),
    now: NOW,
    assetFacts: emptyFacts,
  });
  assert.equal(withinDefault.eligible, false);
  assert.deepEqual(withinDefault.hold_reasons, ["within_retention_window"]);
  assert.equal(withinDefault.expires_at, new Date(NOW.getTime() + 1 * DAY).toISOString());

  const expiredDefault = evaluateSharedAssetRetention({
    scopeType: "project",
    status: "active",
    policy: {
      retention_enabled: DEFAULT_SHARED_ASSET_RETENTION_ENABLED,
      retention_days: DEFAULT_SHARED_ASSET_RETENTION_DAYS,
    },
    latestVersionCreatedAt: new Date(NOW.getTime() - 91 * DAY),
    now: NOW,
    assetFacts: emptyFacts,
  });
  assert.equal(expiredDefault.eligible, true);
  assert.equal(expiredDefault.action, "archive");
  assert.deepEqual(expiredDefault.hold_reasons, []);

  // 显式关闭：即便超过 180 天且无使用记录，绝不自动归档
  const disabled = evaluateSharedAssetRetention({
    scopeType: "project",
    status: "active",
    policy: { retention_enabled: false, retention_days: 30 },
    latestVersionCreatedAt: new Date(NOW.getTime() - 180 * DAY),
    now: NOW,
    assetFacts: emptyFacts,
  });
  assert.equal(disabled.eligible, false);
  assert.equal(disabled.expires_at, null);
  assert.ok(disabled.hold_reasons.includes("retention_disabled"));

  // 双版本场景 1：v1 创建于 120 天前无记录，但 v2 创建于 10 天前（仍在 30 天保留期内）→ 不得归档整项资产
  const freshV2 = evaluateSharedAssetRetention({
    scopeType: "project",
    status: "active",
    policy: { retention_enabled: true, retention_days: 30 },
    latestVersionCreatedAt: new Date(NOW.getTime() - 10 * DAY),
    now: NOW,
    assetFacts: emptyFacts,
  });
  assert.equal(freshV2.eligible, false);
  assert.deepEqual(freshV2.hold_reasons, ["within_retention_window"]);
  assert.equal(freshV2.expires_at, new Date(NOW.getTime() + 20 * DAY).toISOString());

  // 双版本场景 2：v1 无记录，v2 创建于 60 天前但已交付给作业 → 永久受保护，不得归档
  const deliveredV2 = evaluateSharedAssetRetention({
    scopeType: "project",
    status: "active",
    policy: { retention_enabled: true, retention_days: 30 },
    latestVersionCreatedAt: new Date(NOW.getTime() - 60 * DAY),
    now: NOW,
    assetFacts: { ...emptyFacts, deliveredCount: 1 },
  });
  assert.equal(deliveredV2.eligible, false);
  assert.equal(deliveredV2.expires_at, null);
  assert.ok(deliveredV2.hold_reasons.includes("version_delivered"));
});

test("#1807 报告引用、消息附件、活跃作业候选、隔离与近期访问均阻断自动归档，到期且无保护项进入可恢复归档", () => {
  const old = new Date(NOW.getTime() - 60 * DAY);
  const policy = { retention_enabled: true, retention_days: 30 };
  const baseFacts = {
    deliveredCount: 0,
    citedCount: 0,
    messageAttachmentCount: 0,
    activeJobCandidateCount: 0,
    lastOkAccessAt: null as Date | null,
  };

  for (const [label, patch, expectedHold] of [
    ["报告引用", { assetFacts: { ...baseFacts, citedCount: 1 } }, "cited_by_report"],
    ["人工消息附件", { assetFacts: { ...baseFacts, messageAttachmentCount: 1 } }, "attached_to_message"],
    ["活跃作业候选", { assetFacts: { ...baseFacts, activeJobCandidateCount: 2 } }, "active_job_candidate"],
    ["隔离资产", { status: "quarantined" as const }, "quarantined"],
    ["平台资产", { scopeType: "platform" as const }, "non_project_scope"],
    ["Finding 资产", { scopeType: "finding" as const }, "non_project_scope"],
  ] as const) {
    const res = evaluateSharedAssetRetention({
      scopeType: "scopeType" in patch ? patch.scopeType : "project",
      status: "status" in patch ? patch.status : "active",
      policy,
      latestVersionCreatedAt: old,
      now: NOW,
      assetFacts: "assetFacts" in patch ? patch.assetFacts : baseFacts,
    });
    assert.equal(res.eligible, false, label);
    assert.ok(res.hold_reasons.includes(expectedHold), `${label} 应包含 ${expectedHold}`);
    assert.equal(res.expires_at, null, `${label} 不得展示过期归档时间`);
  }

  // 保留期内有服务端访问（5 天前预览成功）→ 延后预计归档时间且不触发归档
  const recentlyAccessed = evaluateSharedAssetRetention({
    scopeType: "project",
    status: "active",
    policy,
    latestVersionCreatedAt: old,
    now: NOW,
    assetFacts: { ...baseFacts, lastOkAccessAt: new Date(NOW.getTime() - 5 * DAY) },
  });
  assert.equal(recentlyAccessed.eligible, false);
  assert.deepEqual(recentlyAccessed.hold_reasons, ["recent_access_observed"]);
  assert.equal(recentlyAccessed.expires_at, new Date(NOW.getTime() + 25 * DAY).toISOString());

  // 过期资产恢复后按 restoredAt 重新计算保留窗口（不伪造访问记录）：5 天内受保护，超过 90 天再次到期
  const restoredRecently = evaluateSharedAssetRetention({
    scopeType: "project",
    status: "active",
    policy: { retention_enabled: true, retention_days: 90 },
    latestVersionCreatedAt: new Date(NOW.getTime() - 120 * DAY),
    restoredAt: new Date(NOW.getTime() - 5 * DAY),
    now: NOW,
    assetFacts: baseFacts,
  });
  assert.equal(restoredRecently.eligible, false);
  assert.deepEqual(restoredRecently.hold_reasons, ["within_retention_window"]);
  assert.equal(restoredRecently.expires_at, new Date(NOW.getTime() + 85 * DAY).toISOString());

  const restoredExpired = evaluateSharedAssetRetention({
    scopeType: "project",
    status: "active",
    policy: { retention_enabled: true, retention_days: 90 },
    latestVersionCreatedAt: new Date(NOW.getTime() - 120 * DAY),
    restoredAt: new Date(NOW.getTime() - 91 * DAY),
    now: NOW,
    assetFacts: baseFacts,
  });
  assert.equal(restoredExpired.eligible, true);
  assert.deepEqual(restoredExpired.hold_reasons, []);
  assert.equal(restoredExpired.expires_at, new Date(NOW.getTime() - 1 * DAY).toISOString());

  // 项目显式开启保留期 + 超过 30 天 + 全版本无交付/引用/附件/活跃作业/近期访问 → 可恢复归档
  const eligible = evaluateSharedAssetRetention({
    scopeType: "project",
    status: "active",
    policy,
    latestVersionCreatedAt: old,
    now: NOW,
    assetFacts: baseFacts,
  });
  assert.equal(eligible.eligible, true);
  assert.equal(eligible.action, "archive");
  assert.deepEqual(eligible.hold_reasons, []);
  assert.equal(eligible.expires_at, new Date(old.getTime() + 30 * DAY).toISOString());
});

test("#1807 后台保留巡检支持 intervalSec=0 关闭、仅含可恢复归档且覆盖全部 5 种活跃作业状态", () => {
  let runs = 0;
  const stopDisabled = startSharedAssetRetentionCleanup({
    intervalSec: 0,
    runPass: async () => {
      runs += 1;
      return { projectsScanned: 0, archivedCount: 0 };
    },
  });
  stopDisabled();
  assert.equal(runs, 0);

  // 校验活跃作业状态保护严格匹配 schema.sql 的 5 种活跃状态，不含无效状态，且不存在物理 Blob 删除路径
  assert.deepEqual([...ACTIVE_JOB_STATUSES_FOR_RETENTION], ["pending", "claimed", "provisioning", "running", "waiting_human"]);
  const source = readFileSync(new URL("./usage-retention.ts", import.meta.url), "utf8");
  // 绑定和冻结快照的状态筛选由 shared-assets.integration.test.ts 在 PostgreSQL 中逐项验证。
  assert.doesNotMatch(source, /DELETE FROM shared_asset_blobs/);
  assert.doesNotMatch(source, /store\.delete/);

  const paths = buildOpenApiDocument().paths as Record<string, Record<string, any>>;
  const policy = paths["/projects/{id}/shared-assets/policy"];
  assert.equal(policy.get.responses["200"].content["application/json"].schema.properties.retention_enabled.type, "boolean");
  assert.equal(policy.patch.requestBody.content["application/json"].schema.properties.retention_days.type, "integer");
  assert.equal(policy.patch.requestBody.content["application/json"].schema.properties.retention_action, undefined);
  const sweep = paths["/projects/{id}/shared-assets/retention/sweep"].post;
  assert.equal(sweep["x-deepsonar-scope"], "assets:write");
  assert.equal(sweep.requestBody.content["application/json"].schema.properties.dry_run.default, true);
  const restore = paths["/shared-assets/{id}/restore"].post;
  assert.equal(restore["x-deepsonar-scope"], "assets:write");
  const detail = paths["/shared-assets/{id}"].get.responses["200"].content["application/json"].schema.properties;
  assert.ok(detail.usage && detail.versions_usage && detail.retention);
});
