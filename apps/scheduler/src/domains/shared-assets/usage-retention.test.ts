import assert from "node:assert/strict";
import test from "node:test";
import { buildOpenApiDocument } from "../../openapi.js";
import {
  ACTIVE_JOB_STATUSES_FOR_RETENTION,
  buildSharedAssetUsageSummary,
  DEFAULT_ARCHIVED_PURGE_DAYS,
  DEFAULT_CANVAS_ARTIFACT_RETENTION_DAYS,
  DEFAULT_SHARED_ASSET_RETENTION_DAYS,
  DEFAULT_SHARED_ASSET_RETENTION_ENABLED,
  evaluateArchivedAssetPurge,
  evaluateCanvasArtifactPurge,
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

test("#2014 逻辑归档与物理删除解耦：默认 90/30/7 天策略成立，历史交付/引用/附件不再永久阻断逻辑归档", () => {
  assert.equal(DEFAULT_SHARED_ASSET_RETENTION_ENABLED, true);
  assert.equal(DEFAULT_SHARED_ASSET_RETENTION_DAYS, 90);
  assert.equal(DEFAULT_ARCHIVED_PURGE_DAYS, 30);
  assert.equal(DEFAULT_CANVAS_ARTIFACT_RETENTION_DAYS, 7);

  const emptyFacts = {
    deliveredCount: 0,
    citedCount: 0,
    messageAttachmentCount: 0,
    activeJobCandidateCount: 0,
    lastUsedAt: null as Date | null,
    lastOkAccessAt: null as Date | null,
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

  // 双版本场景 2：历史交付/引用/附件已超过 90 天滑动窗口 → 不再永久锁死活跃目录，可进入可恢复归档
  const staleHistoricalUsage = evaluateSharedAssetRetention({
    scopeType: "project",
    status: "active",
    policy: { retention_enabled: true, retention_days: 90 },
    latestVersionCreatedAt: new Date(NOW.getTime() - 120 * DAY),
    now: NOW,
    assetFacts: {
      ...emptyFacts,
      deliveredCount: 2,
      citedCount: 1,
      messageAttachmentCount: 1,
      lastUsedAt: new Date(NOW.getTime() - 95 * DAY),
    },
  });
  assert.equal(staleHistoricalUsage.eligible, true);
  assert.deepEqual(staleHistoricalUsage.hold_reasons, []);

  // 近期使用（交付/引用/消息附件）刷新滑动窗口，返回 recent_usage_observed 并推迟预计归档时间
  const recentUsage = evaluateSharedAssetRetention({
    scopeType: "project",
    status: "active",
    policy: { retention_enabled: true, retention_days: 30 },
    latestVersionCreatedAt: new Date(NOW.getTime() - 60 * DAY),
    now: NOW,
    assetFacts: {
      ...emptyFacts,
      deliveredCount: 1,
      lastUsedAt: new Date(NOW.getTime() - 10 * DAY),
    },
  });
  assert.equal(recentUsage.eligible, false);
  assert.deepEqual(recentUsage.hold_reasons, ["recent_usage_observed"]);
  assert.equal(recentUsage.expires_at, new Date(NOW.getTime() + 20 * DAY).toISOString());
});

test("#2014 活跃作业候选、隔离与非项目作用域阻断逻辑归档，近期访问与恢复时间刷新滑动窗口", () => {
  const old = new Date(NOW.getTime() - 60 * DAY);
  const policy = { retention_enabled: true, retention_days: 30 };
  const baseFacts = {
    deliveredCount: 0,
    citedCount: 0,
    messageAttachmentCount: 0,
    activeJobCandidateCount: 0,
    lastUsedAt: null as Date | null,
    lastOkAccessAt: null as Date | null,
  };

  for (const [label, patch, expectedHold] of [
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
});

test("#2014 Stage 2 归档物理清理宽限期（默认 30 天）与短周期画布工件清理（默认 7 天）判定正确", () => {
  const noRefs = { citedCount: 0, messageAttachmentCount: 0, activeJobCandidateCount: 0 };
  const purgePolicy = { purge_enabled: true, retention_enabled: true, archived_purge_days: 30 };

  const inGrace = evaluateArchivedAssetPurge({
    scopeType: "project",
    status: "archived",
    archivedAt: new Date(NOW.getTime() - 29 * DAY),
    policy: purgePolicy,
    now: NOW,
    assetFacts: noRefs,
  });
  assert.equal(inGrace.eligible, false);
  assert.deepEqual(inGrace.hold_reasons, ["within_archive_grace_window"]);

  const pastGrace = evaluateArchivedAssetPurge({
    scopeType: "project",
    status: "archived",
    archivedAt: new Date(NOW.getTime() - 31 * DAY),
    policy: purgePolicy,
    now: NOW,
    assetFacts: noRefs,
  });
  assert.equal(pastGrace.eligible, true);
  assert.deepEqual(pastGrace.hold_reasons, []);

  for (const [label, patch, expectedHold] of [
    ["报告引用", { assetFacts: { ...noRefs, citedCount: 1 } }, "cited_by_report"],
    ["人工消息附件", { assetFacts: { ...noRefs, messageAttachmentCount: 1 } }, "attached_to_message"],
    ["活跃作业候选", { assetFacts: { ...noRefs, activeJobCandidateCount: 1 } }, "active_job_candidate"],
    ["隔离资产", { status: "quarantined" as const }, "quarantined"],
    ["平台作用域", { scopeType: "platform" as const }, "non_project_scope"],
    ["策略关闭", { policy: { purge_enabled: false, retention_enabled: false, archived_purge_days: 30 } }, "retention_disabled"],
  ] as const) {
    const res = evaluateArchivedAssetPurge({
      scopeType: "scopeType" in patch ? patch.scopeType : "project",
      status: "status" in patch ? patch.status : "archived",
      archivedAt: new Date(NOW.getTime() - 40 * DAY),
      policy: "policy" in patch ? patch.policy : purgePolicy,
      now: NOW,
      assetFacts: "assetFacts" in patch ? patch.assetFacts : noRefs,
    });
    assert.equal(res.eligible, false, label);
    assert.ok(res.hold_reasons.includes(expectedHold), `${label} 应包含 ${expectedHold}`);
  }

  const finished = new Date(NOW.getTime() - 8 * DAY);
  const artifact = {
    scopeType: "project", lifecycle: "canvas_artifact", status: "active",
    policy: { retention_enabled: true, purge_enabled: true, canvas_artifact_retention_days: 7 },
    latestVersionCreatedAt: finished, canvasHasActiveJob: false, now: NOW, assetFacts: noRefs,
  } as const;
  assert.equal(evaluateCanvasArtifactPurge(artifact).eligible, false);
  const completed = { ...artifact, canvasStatus: "completed", canvasPaused: false, canvasCompletedAt: finished } as const;
  assert.equal(evaluateCanvasArtifactPurge(completed).eligible, true);
  assert.equal(evaluateCanvasArtifactPurge({ ...completed, canvasStatus: "archived" }).eligible, true);
  const archived = { ...completed, canvasStatus: "archived", canvasPaused: true } as const;
  assert.equal(evaluateCanvasArtifactPurge(archived).eligible, true);
  for (const [changes, reason] of [
    [{ canvasCompletedAt: null }, "canvas_unfinished"],
    [{ canvasCompletedAt: new Date(NOW.getTime() - 6 * DAY) }, "within_retention_window"],
    [{ canvasHasActiveJob: true }, "active_job_candidate"],
    [{ reviewHold: true }, "review_hold"],
    [{ assetFacts: { ...noRefs, citedCount: 1 } }, "cited_by_report"],
    [{ assetFacts: { ...noRefs, messageAttachmentCount: 1 } }, "attached_to_message"],
    [{ policy: { ...artifact.policy, purge_enabled: false } }, "purge_disabled"],
  ] as const) {
    const protectedArtifact = evaluateCanvasArtifactPurge({ ...archived, ...changes });
    assert.equal(protectedArtifact.eligible, false);
    assert.deepEqual(protectedArtifact.hold_reasons, [reason]);
  }
  for (const canvasStatus of ["active", "completed"] as const) {
    const restored = evaluateCanvasArtifactPurge({ ...archived, canvasStatus });
    assert.equal(restored.eligible, false);
    assert.deepEqual(restored.hold_reasons, ["canvas_unfinished"]);
  }
  for (const blocked of [
    { lifecycle: "project_reusable" }, { canvasHasActiveJob: true }, { canvasStatus: "unfinished" },
    { canvasStatus: undefined }, { canvasPaused: true }, { canvasPaused: undefined }, { canvasCompletedAt: null },
    { latestVersionCreatedAt: new Date(NOW.getTime() - 6 * DAY) }, { assetFacts: { ...noRefs, citedCount: 1 } },
    { reviewHold: true }, { policy: { ...artifact.policy, purge_enabled: false } },
  ] as const) assert.equal(evaluateCanvasArtifactPurge({ ...completed, ...blocked }).eligible, false);
});

test("#1807 后台保留巡检支持 intervalSec=0 关闭、显式授权永久删除且覆盖全部 5 种活跃作业状态", () => {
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

  assert.deepEqual([...ACTIVE_JOB_STATUSES_FOR_RETENTION], ["pending", "claimed", "provisioning", "running", "waiting_human"]);

  const paths = buildOpenApiDocument().paths as Record<string, Record<string, any>>;
  const policy = paths["/projects/{id}/shared-assets/policy"];
  assert.equal(policy.get.responses["200"].content["application/json"].schema.properties.retention_enabled.type, "boolean");
  assert.equal(policy.patch.requestBody.content["application/json"].schema.properties.retention_days.type, "integer");
  assert.equal(policy.patch.requestBody.content["application/json"].schema.properties.canvas_artifact_retention_days.type, "integer");
  assert.equal(policy.patch.requestBody.content["application/json"].schema.properties.archived_purge_days.type, "integer");
  assert.equal(policy.patch.requestBody.content["application/json"].schema.properties.retention_action, undefined);
  const sweep = paths["/projects/{id}/shared-assets/retention/sweep"].post;
  assert.equal(sweep["x-deepsonar-scope"], "assets:write");
  assert.equal(sweep.requestBody.content["application/json"].schema.properties.dry_run.default, true);
  assert.equal(policy.patch.requestBody.content["application/json"].schema.properties.purge_enabled.type, "boolean");
  assert.equal(sweep.requestBody.content["application/json"].schema.properties.confirm_purge.type, "array");
  const restore = paths["/shared-assets/{id}/restore"].post;
  assert.equal(restore["x-deepsonar-scope"], "assets:write");
  const detail = paths["/shared-assets/{id}"].get.responses["200"].content["application/json"].schema.properties;
  assert.ok(detail.usage && detail.versions_usage && detail.retention);
});
