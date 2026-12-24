import assert from "node:assert/strict";
import test from "node:test";
import { toHubRuntimeImageCatalogEntry, type HubRuntimeImageCatalogEntry } from "./hub-runtime-image-capability.js";
import {
  HUB_RUNTIME_IMAGE_SUMMARY_MAX_BYTES,
  formatHubReadyRuntimeImageSummary,
  isEligibleForHubRuntimeImageSummary,
  loadHubReadyRuntimeImageSummaryPrompt,
} from "./hub-runtime-image-summary.js";
import { composeStablePrompt, extractStaticPromptPrefix, PROMPT_DYNAMIC_BOUNDARY } from "./prompt-prefix-stability.js";

function makeEntry(
  imageKey: string,
  overrides: Partial<HubRuntimeImageCatalogEntry> = {},
): HubRuntimeImageCatalogEntry {
  const base = toHubRuntimeImageCatalogEntry({
    image_key: imageKey,
    name: imageKey,
    description: `${imageKey} desc`,
    official: true,
    project_opt_in: imageKey !== "deepsonar-base",
    source_kind: "official",
    tools_json: overrides.tools
      ? overrides.tools.map((name) => ({ name, version: "1.0.0" }))
      : [{ name: "git", version: "2.39" }, { name: "jq", version: "1.6" }],
  })!;
  return { ...base, ...overrides };
}

test("formatHubReadyRuntimeImageSummary 仅包含 ready 镜像、保持单行三列格式且受字节上限约束", () => {
  const entries = [
    makeEntry("deepsonar-base", { readiness: "ready", tools: ["git", "rg", "jq", "python3"] }),
    makeEntry("deepsonar-chrome-test", { readiness: "ready", tools: ["chromium", "playwright-core", "remote-debugging-cdp"] }),
    makeEntry("deepsonar-mobile", { readiness: "ready", tools: ["jadx", "apktool", "adb", "frida"] }),
    makeEntry("deepsonar-reverse", { readiness: "preparing", preparing: true, tools: ["rea", "analyzeHeadless"] }),
    makeEntry("deepsonar-chrome-fuzz", { readiness: "unavailable", error_code: "not_pulled", tools: ["d8", "AFL++"] }),
  ];

  const summary = formatHubReadyRuntimeImageSummary(entries);
  assert.match(summary, /## 当前项目就绪运行镜像能力索引/);
  assert.match(summary, /- deepsonar-base \| .+ \| git, rg, jq, python3/);
  assert.match(summary, /- deepsonar-chrome-test \| .+ \| chromium, playwright-core, remote-debugging-cdp/);
  assert.match(summary, /- deepsonar-mobile \| .+ \| jadx, apktool, adb, frida/);
  assert.equal(summary.includes("deepsonar-reverse"), false, "preparing 镜像不得出现在就绪索引");
  assert.equal(summary.includes("deepsonar-chrome-fuzz"), false, "unavailable 镜像不得出现在就绪索引");
  assert.equal(summary.includes("sha256:"), false, "不得暴露任何 OCI digest");
  assert.equal(summary.includes("ghcr.io"), false, "不得暴露任何 OCI 地址");
  assert.ok(Buffer.byteLength(summary, "utf8") <= HUB_RUNTIME_IMAGE_SUMMARY_MAX_BYTES);

  // 严格字节裁剪与折叠提示（保证容纳标题 + 至少 1 行，同时折掉其余镜像）
  const tight = formatHubReadyRuntimeImageSummary(entries, { maxBytes: 560 });
  assert.ok(Buffer.byteLength(tight, "utf8") <= 560);
  assert.match(tight, /- deepsonar-base \|/);
  assert.equal(tight.includes("deepsonar-mobile"), false);
});

test("Hub 镜像摘要严格隔离非 Hub/盲审/无权限作业，查询失败安全降级且不破坏静态前缀缓存", async () => {
  const projectId = "11111111-1111-4111-8111-111111111111";
  assert.equal(
    isEligibleForHubRuntimeImageSummary({
      jobType: "hub_reason",
      roleKind: "hub",
      projectId,
      controlToolNames: ["list_available_runtime_images"],
    }),
    true,
  );
  for (const jobType of ["verify_finding", "independent_review", "report", "goal_dispatcher", "audit"]) {
    assert.equal(
      isEligibleForHubRuntimeImageSummary({
        jobType,
        roleKind: jobType === "audit" ? "role" : "system",
        projectId,
        controlToolNames: ["list_available_runtime_images"],
      }),
      false,
      `${jobType} must not receive Hub image summary`,
    );
  }
  assert.equal(
    isEligibleForHubRuntimeImageSummary({
      jobType: "hub_reason",
      roleKind: "hub",
      projectId,
      hasKnowledgeAssignment: true,
      controlToolNames: ["list_available_runtime_images"],
    }),
    false,
  );
  assert.equal(
    isEligibleForHubRuntimeImageSummary({
      jobType: "hub_reason",
      roleKind: "hub",
      projectId,
      controlToolNames: ["submit_hub_decision"],
    }),
    false,
  );

  // 失败降级为空串，不抛异常阻塞 Hub 启动
  const degraded = await loadHubReadyRuntimeImageSummaryPrompt(
    {} as never,
    {
      jobType: "hub_reason",
      roleKind: "hub",
      projectId,
      controlToolNames: ["list_available_runtime_images"],
    },
    async () => {
      throw new Error("temporary db timeout");
    },
  );
  assert.equal(degraded, "");

  // 放在 dynamicSuffix 时，镜像变化不影响静态前缀哈希
  const round1 = composeStablePrompt({
    staticPrefix: ["Hub 静态规则", "任务目标：多领域安全评估"],
    dynamicSuffix: [
      "画布（YAML）：\nrev: 1",
      formatHubReadyRuntimeImageSummary([makeEntry("deepsonar-base")]),
    ],
  }).prompt;
  const round2 = composeStablePrompt({
    staticPrefix: ["Hub 静态规则", "任务目标：多领域安全评估"],
    dynamicSuffix: [
      "画布（YAML）：\nrev: 2",
      formatHubReadyRuntimeImageSummary([makeEntry("deepsonar-base"), makeEntry("deepsonar-reverse")]),
    ],
  }).prompt;
  assert.ok(round1.includes(PROMPT_DYNAMIC_BOUNDARY));
  assert.equal(extractStaticPromptPrefix(round1).prefixSha256, extractStaticPromptPrefix(round2).prefixSha256);
});
