import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  evaluatePullTaskCatalogAlignment,
  formatPullElapsed,
  isRegistryChannelSwitchLocked,
  isRuntimeImagePullBusyError,
  preferredPullItem,
  projectBindingQueuedNotice,
  projectBindingDeferredNotice,
  pullHeadline,
  pullItemStatusLabel,
  readinessLabel,
  pullPurposeLabel,
  registryChannelBusyNotice,
  registryChannelDeferredNotice,
  registryChannelSelectValue,
  shouldKeepPollingPullStatus,
  shouldRefreshRegistryAfterPullUpdate,
  shortImageRef,
} from "./runtime-image-pull";

test("pull purpose and item labels stay readable for project enablement", () => {
  assert.equal(pullPurposeLabel("project_binding:abc:img"), "项目启用");
  assert.equal(pullPurposeLabel("admin_bulk"), "注册表预热");
  assert.equal(pullPurposeLabel("registry_channel:github"), "仓库通道切换");
  assert.equal(pullItemStatusLabel("running"), "拉取中");
  assert.equal(pullItemStatusLabel("interrupted"), "已中断");
  assert.equal(shortImageRef("ghcr.io/summersec/deepsonar-openharmony-audit@sha256:0123456789abcdef"), "sha256:0123456789ab");
  assert.equal(
    projectBindingDeferredNotice("DeepSonar Chrome Audit"),
    "已加入拉取队列：DeepSonar Chrome Audit；绑定尚未保存，该项就绪后会自动启用",
  );
});

test("preferred pull item skips a failed digest so retry can bind", () => {
  const failed = { image_key: "kali", status: "failed" as const };
  const queued = { image_key: "kali", status: "queued" as const };
  assert.equal(preferredPullItem([failed], "kali")?.status, "failed");
  assert.equal(preferredPullItem([failed, queued], "kali")?.status, "queued");
  assert.equal(shouldKeepPollingPullStatus("succeeded", 1), true);
  assert.equal(shouldKeepPollingPullStatus("succeeded", 0), false);
  assert.equal(shouldKeepPollingPullStatus("running", 0), true);
});

test("busy errors are treated as queue progress, not a hard wait", () => {
  assert.equal(isRuntimeImagePullBusyError("PUT /projects/x/runtime-images/y -> 409: runtime_image_preparation_busy: already running"), true);
  assert.equal(projectBindingQueuedNotice("DeepSonar Kali", {
    task_id: "task",
    purpose: "project_binding:p:i",
    status: "running",
    started_at: "2026-08-18T16:00:00.000Z",
    finished_at: null,
    total: 2,
    completed: 0,
    items: [],
  }), "已加入拉取队列：DeepSonar Kali（0/2）");
  assert.equal(pullHeadline({
    task_id: "task",
    status: "running",
    started_at: null,
    finished_at: null,
    total: 2,
    completed: 1,
    succeeded: 1,
    failed: 0,
    items: [],
  }), "拉取进度 1/2（成功 1 · 失败 0）");
  assert.equal(formatPullElapsed("2026-08-18T16:00:00.000Z", "2026-08-18T16:01:05.000Z"), "1m 5s");
  assert.equal(pullHeadline({
    task_id: "task",
    status: "interrupted",
    started_at: null,
    finished_at: "2026-09-06T00:01:00.000Z",
    total: 1,
    completed: 0,
    items: [],
  }), "拉取被 Scheduler 重启中断，可重新拉取");
  assert.equal(shouldKeepPollingPullStatus("interrupted", 0), false);
  assert.equal(readinessLabel("preparing"), "准备中");
});

test("project runtime image page polls the shared pull-status panel", () => {
  const page = readFileSync(new URL("./pages/RuntimeImagesPage.tsx", import.meta.url), "utf8");
  assert.match(page, /api\.runtimeImagesPullStatus\(\)/);
  assert.match(page, /pullHeadline\(pullStatus\)/);
  assert.match(page, /projectBindingQueuedNotice/);
  assert.match(page, /pendingProjectBinds/);
  assert.match(page, /preferredPullItem/);
  assert.match(page, /shouldKeepPollingPullStatus/);
  assert.match(page, /readinessLabel/);
  assert.match(page, /image_status/);
  assert.doesNotMatch(page, /请等待完成后再启用/);
  assert.doesNotMatch(page, /if \(projectId\) return;\s*void api\.runtimeImagesPullStatus/);
});

test("channel switch busy is progress, not a hard failure", () => {
  assert.equal(
    registryChannelDeferredNotice("GitHub Container Registry", 3),
    "正在后台准备 GitHub Container Registry 的 3 个镜像；当前通道未切换，完成后会自动保存",
  );
  assert.equal(registryChannelBusyNotice({
    task_id: "task",
    purpose: "admin_bulk",
    status: "running",
    started_at: null,
    finished_at: null,
    total: 2,
    completed: 1,
    items: [],
  }), "当前拉取任务未完成（注册表预热 1/2），完成后会自动切换通道");
  assert.equal(registryChannelSelectValue("github", "aliyun-acr"), "github");
  assert.equal(registryChannelSelectValue(null, "aliyun-acr"), "aliyun-acr");
  assert.equal(isRegistryChannelSwitchLocked("github", { status: "running" }, null), true);
  assert.equal(isRegistryChannelSwitchLocked("github", { status: "failed" }, null), false);
  assert.equal(isRuntimeImagePullBusyError("PATCH /runtime-images/registry/channel -> 409: runtime_image_preparation_busy"), true);

  const page = readFileSync(new URL("./pages/RuntimeImagesPage.tsx", import.meta.url), "utf8");
  assert.match(page, /registryChannelSelectValue\(pendingChannel/);
  assert.match(page, /isRegistryChannelSwitchLocked\(pendingChannel/);
  assert.match(page, /registryChannelBusyNotice/);
  assert.match(page, /persistRegistryChannel\(channel\)/);
  assert.match(page, /isRuntimeImagePullBusyError\(message\)/);
  assert.match(page, /rememberInFlightChannel/);
});

test("failed pull headline exposes succeeded/failed/total counts", () => {
  assert.equal(pullHeadline({
    task_id: "task",
    status: "failed",
    started_at: null,
    finished_at: "2026-10-13T00:00:00.000Z",
    total: 13,
    completed: 13,
    succeeded: 12,
    failed: 1,
    items: [],
  }), "拉取完成：成功 12 / 失败 1 / 共 13");
});

test("historical succeeded pull with old digests is flagged stale against current registry status", () => {
  const oldA = `sha256:${"1".repeat(64)}`;
  const oldB = `sha256:${"2".repeat(64)}`;
  const newA = `sha256:${"a".repeat(64)}`;
  const newB = `sha256:${"b".repeat(64)}`;

  const alignment = evaluatePullTaskCatalogAlignment(
    {
      status: "succeeded",
      items: [
        { image_key: "deepsonar-base", image_ref: `ghcr.io/summersec/deepsonar-base@${oldA}`, target_digest: oldA, status: "succeeded", error: null },
        { image_key: "deepsonar-reverse", image_ref: `ghcr.io/summersec/deepsonar-reverse@${oldB}`, target_digest: oldB, status: "succeeded", error: null },
      ],
    },
    [
      { image_key: "deepsonar-base", immutable_ref: `ghcr.io/summersec/deepsonar-base@${newA}`, readiness: "ready" },
      { image_key: "deepsonar-reverse", immutable_ref: `ghcr.io/summersec/deepsonar-reverse@${newB}`, readiness: "unavailable" },
    ],
  );
  assert.equal(alignment.isStaleForCurrentCatalog, true);
  assert.equal(alignment.outdatedItemCount, 2);
  assert.equal(alignment.unpulledCurrentCount, 1);
  assert.equal(alignment.outdatedByKey.has("deepsonar-reverse"), true);

  const fresh = evaluatePullTaskCatalogAlignment(
    {
      status: "succeeded",
      items: [
        { image_key: "deepsonar-base", image_ref: `ghcr.io/summersec/deepsonar-base@${newA}`, target_digest: newA, status: "succeeded", error: null },
      ],
    },
    [
      { image_key: "deepsonar-base", immutable_ref: `ghcr.io/summersec/deepsonar-base@${newA}`, readiness: "ready" },
    ],
  );
  assert.equal(fresh.isStaleForCurrentCatalog, false);
  assert.equal(fresh.outdatedItemCount, 0);

  const running = evaluatePullTaskCatalogAlignment(
    {
      status: "running",
      items: [
        { image_key: "deepsonar-base", image_ref: `ghcr.io/summersec/deepsonar-base@${oldA}`, target_digest: oldA, status: "succeeded", error: null },
      ],
    },
    [
      { image_key: "deepsonar-base", immutable_ref: `ghcr.io/summersec/deepsonar-base@${newA}`, readiness: "preparing" },
    ],
  );
  assert.equal(running.isStaleForCurrentCatalog, false);
});

test("registry image_status refreshes when active pull progresses or finishes", () => {
  assert.equal(
    shouldRefreshRegistryAfterPullUpdate(
      { taskId: "t1", status: "running", completed: 1 },
      { task_id: "t1", status: "running", completed: 2 },
    ),
    true,
  );
  assert.equal(
    shouldRefreshRegistryAfterPullUpdate(
      { taskId: "t1", status: "running", completed: 2 },
      { task_id: "t1", status: "succeeded", completed: 2 },
    ),
    true,
  );
  assert.equal(
    shouldRefreshRegistryAfterPullUpdate(
      { taskId: "t1", status: "succeeded", completed: 2 },
      { task_id: "t1", status: "succeeded", completed: 2 },
    ),
    false,
  );

  const page = readFileSync(new URL("./pages/RuntimeImagesPage.tsx", import.meta.url), "utf8");
  assert.match(page, /evaluatePullTaskCatalogAlignment/);
  assert.match(page, /shouldRefreshRegistryAfterPullUpdate/);
});
