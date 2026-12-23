import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  PLATFORM_CONTROL_HTTP_BOOTSTRAP,
} from "./platform-control-skill.js";
import {
  PLATFORM_CONTROL_CALLING_RULES,
  PLATFORM_CONTROL_CALLING_RULES_COMPACT,
  platformControlNudge,
  platformControlPrompt,
  platformToolGuide,
} from "./platform-tools.js";
import { composeStablePrompt, extractStaticPromptPrefix, PROMPT_DYNAMIC_BOUNDARY } from "./prompt-prefix-stability.js";
import {
  appendDynamicPromptSuffix,
  buildReportPromptParts,
  buildWorkerRolePromptParts,
  composeRolePrompt,
  measurePromptPrefixLcp,
} from "./role-prompt-prefix.js";
import { buildVerifyJobPromptParts } from "./verify-prompt.js";
import { buildGoalDispatcherPromptParts } from "./domains/project-goal-autopilot/runtime-bridge.js";
import { PLATFORM_SYSTEM_PROMPT } from "./executor-real.js";

const executorSource = readFileSync(new URL("./executor-real.ts", import.meta.url), "utf8");

test("A-T1: PLATFORM_CONTROL_HTTP_BOOTSTRAP stays authoritative in system prompt and is not duplicated in startup prompt or runtime toolGuide", () => {
  // 系统提示词保留单处完整权威引导
  assert.ok(PLATFORM_SYSTEM_PROMPT.includes(PLATFORM_CONTROL_HTTP_BOOTSTRAP));

  // 默认 platformControlPrompt 走精简引导，节省显著字符并保留关键 HTTP 契约
  const startupPrompt = platformControlPrompt(
    ["emit_fact", "mark_job_done"],
    "每获得新增事实调用 emit_fact，结束后调用 mark_job_done。",
  );
  assert.equal(startupPrompt.includes(PLATFORM_CONTROL_HTTP_BOOTSTRAP), false);
  assert.ok(startupPrompt.startsWith(PLATFORM_CONTROL_CALLING_RULES_COMPACT));
  assert.match(startupPrompt, /不是 CLI 原生工具/);
  assert.match(startupPrompt, /capabilities_list/);
  assert.match(startupPrompt, /operations\/:operationId/);
  assert.match(startupPrompt, /DEEPSONAR_CONTROL_TOKEN_FILE/);
  assert.match(startupPrompt, /Idempotency-Key/);
  assert.match(startupPrompt, /X-DeepSonar-Proposal-Revision/);
  assert.ok(
    PLATFORM_CONTROL_CALLING_RULES.length - PLATFORM_CONTROL_CALLING_RULES_COMPACT.length >= 600,
    "精简控制面引导应显著短于完整 bootstrap",
  );

  // executor-real.ts 运行期工作区文档关闭重复 bootstrap
  const compactGuide = platformToolGuide(["emit_fact", "mark_job_done"], { includeBootstrap: false });
  assert.equal(compactGuide.includes(PLATFORM_CONTROL_HTTP_BOOTSTRAP), false);
  assert.ok(compactGuide.startsWith(PLATFORM_CONTROL_CALLING_RULES_COMPACT));
  assert.match(executorSource, /platformToolGuide\(controlToolNames,\s*\{\s*includeBootstrap:\s*false\s*\}\)/);

  // 完成催促仍保留完整调用规则（兼容既有恢复契约）
  const nudge = platformControlNudge(["mark_job_done"], "worker");
  assert.ok(nudge.startsWith(PLATFORM_CONTROL_CALLING_RULES));
});

test("A-T1: all roles (hub, role, audit, verify, report, goal_dispatcher) keep byte-identical static prefixes across rounds", () => {
  const commonStaticPrefix = [
    platformControlPrompt(["emit_fact", "mark_job_done"], "结束后通过 HTTP 调用 mark_job_done。"),
    "控制传输见 deepsonar-control Skill。",
  ];

  // 1. Hub
  const hubRound1 = composeStablePrompt({
    staticPrefix: ["Hub 静态编排规则", "任务目标：审计登录模块", ...commonStaticPrefix],
    dynamicSuffix: ["画布（YAML）：\nrevision: 1\nnodes: []", "触发：user_task"],
  }).prompt;
  const hubRound2 = composeStablePrompt({
    staticPrefix: ["Hub 静态编排规则", "任务目标：审计登录模块", ...commonStaticPrefix],
    dynamicSuffix: ["画布（YAML）：\nrevision: 9\nnodes:\n  - id: n1\n    type: fact", "触发：graph_progress"],
  }).prompt;

  // 2. Role (explore / review / test)
  const roleParts1 = buildWorkerRolePromptParts({
    isAudit: false,
    workerPrompt: "第 1 轮：梳理登录入口",
    graphYaml: "revision: 1\nfacts: []",
    taskGoal: "审计登录模块",
  });
  const roleParts2 = buildWorkerRolePromptParts({
    isAudit: false,
    workerPrompt: "第 2 轮：复测会话固定问题",
    graphYaml: "revision: 5\nfacts:\n  - id: f1",
    taskGoal: "审计登录模块",
  });
  const roleRound1 = composeRolePrompt({
    roleKind: "role",
    roleStaticPrefix: roleParts1.staticPrefix,
    commonStaticPrefix,
    dynamicSuffix: roleParts1.dynamicSuffix,
  }).prompt;
  const roleRound2 = composeRolePrompt({
    roleKind: "role",
    roleStaticPrefix: roleParts2.staticPrefix,
    commonStaticPrefix,
    dynamicSuffix: roleParts2.dynamicSuffix,
  }).prompt;

  // 3. Audit
  const auditParts1 = buildWorkerRolePromptParts({
    isAudit: true,
    workerPrompt: "第 1 轮：检查 reset token",
    graphYaml: "revision: 2\nfindings: []",
    taskGoal: "审计登录模块",
  });
  const auditParts2 = buildWorkerRolePromptParts({
    isAudit: true,
    workerPrompt: "第 2 轮：检查 OAuth state 校验",
    graphYaml: "revision: 8\nfindings:\n  - id: fd1",
    taskGoal: "审计登录模块",
  });
  const auditRound1 = composeRolePrompt({
    roleKind: "audit",
    roleStaticPrefix: auditParts1.staticPrefix,
    commonStaticPrefix,
    dynamicSuffix: auditParts1.dynamicSuffix,
  }).prompt;
  const auditRound2 = composeRolePrompt({
    roleKind: "audit",
    roleStaticPrefix: auditParts2.staticPrefix,
    commonStaticPrefix,
    dynamicSuffix: auditParts2.dynamicSuffix,
  }).prompt;

  // 4. Verify
  const verifyParts1 = buildVerifyJobPromptParts({
    attempt: 1,
    subject: { id: "f-1", location: "auth.ts:10" },
    evidenceJson: JSON.stringify({ review: [{ id: "r1" }], test: [] }),
    taskGoal: "审计登录模块",
    graphYaml: "scope: verify\nrev: 1",
  });
  const verifyParts2 = buildVerifyJobPromptParts({
    attempt: 2,
    subject: { id: "f-2", location: "oauth.ts:88" },
    evidenceJson: JSON.stringify({ review: [{ id: "r2" }], test: [{ id: "t2" }] }),
    taskGoal: "审计登录模块",
    graphYaml: "scope: verify\nrev: 7",
  });
  const verifyRound1 = composeRolePrompt({
    roleKind: "verify",
    roleStaticPrefix: verifyParts1.staticPrefix,
    commonStaticPrefix,
    dynamicSuffix: verifyParts1.dynamicSuffix,
  }).prompt;
  const verifyRound2 = composeRolePrompt({
    roleKind: "verify",
    roleStaticPrefix: verifyParts2.staticPrefix,
    commonStaticPrefix,
    dynamicSuffix: verifyParts2.dynamicSuffix,
  }).prompt;

  // 5. Report
  const reportParts1 = buildReportPromptParts({
    findingScoped: false,
    reportVersion: 1,
    quantityNote: "数值口径逐字保留。",
    taskReportFormatNote: "输出五类章节。",
    taskGoal: "审计登录模块",
    counts: { confirmed: 1, refuted: 0, inconclusive: 0, needsHuman: 0, excluded: 0, total: 1 },
    inputBlock: JSON.stringify({ findings: [{ id: "f-1" }] }),
    graphYaml: "scope: report\nrev: 1",
  });
  const reportParts2 = buildReportPromptParts({
    findingScoped: false,
    reportVersion: 2,
    quantityNote: "数值口径逐字保留。",
    taskReportFormatNote: "输出五类章节。",
    taskGoal: "审计登录模块",
    counts: { confirmed: 3, refuted: 1, inconclusive: 0, needsHuman: 0, excluded: 0, total: 4 },
    inputBlock: JSON.stringify({ findings: [{ id: "f-1" }, { id: "f-2" }] }),
    graphYaml: "scope: report\nrev: 12",
  });
  const reportRound1 = composeRolePrompt({
    roleKind: "report",
    roleStaticPrefix: reportParts1.staticPrefix,
    commonStaticPrefix,
    dynamicSuffix: reportParts1.dynamicSuffix,
  }).prompt;
  const reportRound2 = composeRolePrompt({
    roleKind: "report",
    roleStaticPrefix: reportParts2.staticPrefix,
    commonStaticPrefix,
    dynamicSuffix: reportParts2.dynamicSuffix,
  }).prompt;

  // 6. Goal Dispatcher (含不同键序的 project_summary)
  const goalParts1 = buildGoalDispatcherPromptParts({
    goal_round_number: 1,
    goal_revision: 1,
    goal_text: "覆盖认证与支付模块",
    trigger_signal: "project_idle",
    allowed_dispatch_count: 2,
    project_summary: { z: 1, a: { b: 2, a: 1 } },
  });
  const goalParts2 = buildGoalDispatcherPromptParts({
    goal_round_number: 1,
    goal_revision: 1,
    goal_text: "覆盖认证与支付模块",
    trigger_signal: "task_completed",
    allowed_dispatch_count: 1,
    project_summary: { completed: 3, active: 0 },
  });
  const goalRound1 = composeRolePrompt({
    roleKind: "goal_dispatcher",
    roleStaticPrefix: goalParts1.staticPrefix,
    commonStaticPrefix,
    dynamicSuffix: goalParts1.dynamicSuffix,
  }).prompt;
  const goalRound2 = composeRolePrompt({
    roleKind: "goal_dispatcher",
    roleStaticPrefix: goalParts2.staticPrefix,
    commonStaticPrefix,
    dynamicSuffix: goalParts2.dynamicSuffix,
  }).prompt;

  for (const [label, r1, r2] of [
    ["hub", hubRound1, hubRound2],
    ["role", roleRound1, roleRound2],
    ["audit", auditRound1, auditRound2],
    ["verify", verifyRound1, verifyRound2],
    ["report", reportRound1, reportRound2],
    ["goal_dispatcher", goalRound1, goalRound2],
  ] as const) {
    assert.ok(r1.includes(PROMPT_DYNAMIC_BOUNDARY), `${label} round1 must include dynamic boundary`);
    assert.ok(r2.includes(PROMPT_DYNAMIC_BOUNDARY), `${label} round2 must include dynamic boundary`);
    const lcp = measurePromptPrefixLcp(r1, r2);
    assert.equal(lcp.staticPrefixIdentical, true, `${label} static prefix must be byte-identical across rounds`);
    assert.equal(lcp.prefixSha256A, lcp.prefixSha256B, `${label} prefixSha256 must match`);
    assert.ok(
      lcp.lcpChars >= lcp.staticPrefixChars + PROMPT_DYNAMIC_BOUNDARY.length,
      `${label} LCP (${lcp.lcpChars}) must cover entire staticPrefix (${lcp.staticPrefixChars}) + boundary`,
    );
  }
});

test("A-T1: appendDynamicPromptSuffix keeps static prefix immutable on checkpoint / Hub session resume", () => {
  const base = composeStablePrompt({
    staticPrefix: ["静态规则段 A", "静态控制面引导 B"],
    dynamicSuffix: ["画布（YAML）：\nrevision: 3"],
  }).prompt;
  const before = extractStaticPromptPrefix(base);
  const withCheckpoint = appendDynamicPromptSuffix(base, "人工回复续接：请继续验证回调接口。");
  const withHubResume = appendDynamicPromptSuffix(withCheckpoint, "跨轮恢复摘要：since_revision=3");
  const after = extractStaticPromptPrefix(withHubResume);

  assert.equal(after.prefixSha256, before.prefixSha256);
  assert.equal(after.staticPrefix, before.staticPrefix);
  assert.ok(withHubResume.endsWith("跨轮恢复摘要：since_revision=3"));

  // executor-real.ts 不得再把续接文本前置拼接到 initialInput 头部
  assert.match(executorSource, /appendDynamicPromptSuffix\(initialInput,\s*checkpointContext\.continuationInput\)/);
  assert.match(executorSource, /appendDynamicPromptSuffix\(initialInput,\s*hubResume\.continuationInput\)/);
  assert.doesNotMatch(executorSource, /initialInput\s*=\s*`\$\{hubResume\.continuationInput\}/);
});
