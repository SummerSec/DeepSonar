/**
 * #648: role prompt / Verification evidence / platform-tool allowlist alignment.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  DONE_SUMMARY_MAX_BYTES,
  EmitFindingDirectPayload,
  DonePayload,
  ReadProjectKnowledgePayload,
  RecordKnowledgeFeedbackPayload,
  SearchProjectKnowledgePayload,
  VERIFY_REPORT_PLATFORM_TOOLS,
  allowedPlatformTools,
  resolvePlatformTools,
} from "@deepsonar/shared-types";
import { instructionDocument, resultContract, PLATFORM_SYSTEM_PROMPT } from "./executor-real.js";
import { platformControlNudge, platformControlPrompt, platformToolGuide } from "./platform-tools.js";
import { buildVerifyJobPrompt } from "./verify-prompt.js";
import { RUNTIME_TEST_TOOLCHAIN_POLICY, withRuntimeTestToolchainPolicy, runtimeEvidencePolicy, SPECIALTY_RUNTIME_IMAGE_POLICIES } from "./domains/role-runtime-snapshot/application.js";

const schemaSql = readFileSync(new URL("../../../database/schema.sql", import.meta.url), "utf8");
const executorSource = readFileSync(new URL("./executor-real.ts", import.meta.url), "utf8");
const platformToolsSource = readFileSync(new URL("./platform-tools.ts", import.meta.url), "utf8");

test("#648 verify prompt examples only use supports|refutes|inconclusive (no rejects)", () => {
  const prompt = buildVerifyJobPrompt({
    attempt: 2,
    subject: { id: "00000000-0000-4000-8000-000000000099", location: "a.ts:1" },
    evidenceJson: "{}",
    taskGoal: "goal",
  });
  assert.match(prompt, /outcome=supports/);
  assert.match(prompt, /outcome=refutes/);
  assert.match(prompt, /supports\|refutes\|inconclusive/);
  assert.doesNotMatch(prompt, /rejects/);
});

test("#648 Hub verify bounce hints only allow review or test", () => {
  assert.match(executorSource, /只能派发 review 或 test/);
  assert.match(executorSource, /不得派发 audit\/explore/);
  assert.doesNotMatch(
    executorSource,
    /派发普通角色（review\/test\/audit\/explore/,
  );
  // Scheduler rejection path remains the hard gate.
  const sideEffects = readFileSync(
    new URL("./domains/event-ingestion/side-effects.ts", import.meta.url),
    "utf8",
  );
  assert.match(sideEffects, /\["review", "test"\]/);
  assert.match(sideEffects, /verify_rework.*verify_failed|verify_failed.*verify_rework/);
});

test("#648 mark_job_done summary copy uses 8192 UTF-8 bytes", () => {
  assert.equal(DONE_SUMMARY_MAX_BYTES, 8192);
  assert.match(platformToolsSource, /最多 8192 UTF-8 字节/);
  assert.doesNotMatch(platformToolsSource, /最多 10000/);
  const guide = platformToolGuide(["mark_job_done"]);
  assert.match(guide, /8192 UTF-8 字节/);
  assert.match(guide, /确定性模板.*Finding ID/);
});

test("#648 verify/report empty platform_tools_json expands to strict allowlist only", () => {
  assert.deepEqual(VERIFY_REPORT_PLATFORM_TOOLS, [
    "emit_progress",
    "mark_job_done",
    "ack_human_message",
    "list_available_skills",
    "search_skills",
    "pull_skill",
  ]);
  for (const role of ["verify", "report"] as const) {
    const tools = resolvePlatformTools(role, "system", {});
    assert.deepEqual(tools.sort(), [...VERIFY_REPORT_PLATFORM_TOOLS].sort());
    assert.equal(tools.includes("emit_fact"), false);
    assert.equal(tools.includes("emit_finding"), false);
    assert.equal(tools.includes("request_human"), false);
    assert.deepEqual(allowedPlatformTools(role, "system").sort(), [...VERIFY_REPORT_PLATFORM_TOOLS].sort());
  }
  // Ordinary roles still expand empty config to the full catalog (minus explicit false).
  const audit = resolvePlatformTools("audit", "role", {});
  assert.ok(audit.includes("emit_finding"));
  assert.ok(audit.includes("emit_fact"));
  assert.ok(audit.length > VERIFY_REPORT_PLATFORM_TOOLS.length);
});

test("#648 schema seed documents verify terminals and report five sections", () => {
  assert.match(schemaSql, /outcome=supports.*confirmed|supports` 且门禁通过/);
  assert.match(schemaSql, /outcome=refutes.*refuted|全量 `outcome=refutes`/);
  assert.match(schemaSql, /inconclusive/);
  assert.match(schemaSql, /可修复的证据不足/);
  assert.doesNotMatch(schemaSql, /否定结论走 rework/);
  assert.match(schemaSql, /固定五类章节/);
  assert.match(schemaSql, /已确认/);
  assert.match(schemaSql, /已排除/);
  assert.match(schemaSql, /未证实/);
  assert.match(schemaSql, /待人工确认/);
  assert.match(schemaSql, /未自动验证/);
  assert.match(schemaSql, /禁止访问 Scheduler 管理 API/);
  assert.match(schemaSql, /结果仅允许通过本 Job 的受治理平台工具提交/);
  assert.doesNotMatch(schemaSql, /行号等细节可以后补/);
  assert.match(schemaSql, /重置令牌可重复使用/);
  assert.match(schemaSql, /成功重置后令牌未失效/);
});

test("RoleConfig seed prompts do not embed the platform control Skill", () => {
  const seedStart = schemaSql.indexOf("INSERT INTO role_configs (role_id, agent_cli, instructions_markdown, runtime_image_key)");
  const seedEnd = schemaSql.indexOf(") AS templates(name, instructions) ON templates.name = r.name", seedStart);
  assert.ok(seedStart >= 0 && seedEnd > seedStart, "role config seed block missing");
  const rolePromptSeed = schemaSql.slice(seedStart, seedEnd);
  assert.doesNotMatch(rolePromptSeed, /deepsonar-control/);
  assert.doesNotMatch(rolePromptSeed, /静态[^\n]*Skill/);
  // The control Skill remains platform-owned in the runtime composition.
  assert.match(executorSource, /injectPlatformControlSkill\(snapshot\.skills\)/);
  assert.match(executorSource, /deepsonar-control Skill/);
});

test("RoleConfig seed prompts point Agents to self-service Skill pulling", () => {
  const seedStart = schemaSql.indexOf("INSERT INTO role_configs (role_id, agent_cli, instructions_markdown, runtime_image_key)");
  const seedEnd = schemaSql.indexOf(") AS templates(name, instructions) ON templates.name = r.name", seedStart);
  const rolePromptSeed = schemaSql.slice(seedStart, seedEnd);
  // 平台机制正文由 executor 按本 Job 实际授权注入；种子只留一句指向它的短指针（10 个内置角色含 goal_dispatcher）。
  assert.equal((rolePromptSeed.match(/「动态系统工具与结果契约」/g) ?? []).length, 10);
  assert.doesNotMatch(rolePromptSeed, /平台控制、Skill 拉取/);
  assert.doesNotMatch(rolePromptSeed, /可行动人工请求/);
  assert.doesNotMatch(rolePromptSeed, /单 Job 最多/);
  assert.doesNotMatch(rolePromptSeed, /完整画布/);
  assert.doesNotMatch(rolePromptSeed, /deepsonar-control/);
  assert.match(rolePromptSeed, /list_available_skills/);
  assert.match(rolePromptSeed, /search_skills/);
  assert.match(rolePromptSeed, /pull_skill/);
  const auditSeed = seededRole("audit");
  assert.ok(auditSeed.includes("vuln-definitions"), "audit prompt must guide pulling vuln-definitions");
  assert.ok(auditSeed.includes("vuln-definitions-*"), "audit prompt must guide pulling vuln-definitions-*");
  assert.ok(auditSeed.includes("不得猜测 `selector`"), "audit prompt must include empty-catalog fallback");
  for (const name of ["explore", "analyze", "review", "test", "code", "hub_reason", "verify", "report", "goal_dispatcher"] as const) {
    assert.doesNotMatch(seededRole(name), /vuln-definitions/, `${name} must not hardcode vuln-definitions`);
  }
});

test("Hub prompt treats injected YAML as an initial projection and scopes Worker edits", () => {
  assert.match(schemaSql, /画布（YAML）.*初始投影/);
  assert.match(schemaSql, /graph_query.*overview/);
  assert.match(schemaSql, /必须明确目标材料是只读还是允许修改/);
  assert.match(executorSource, /画布 YAML 是启动时的初始投影/);
  assert.match(executorSource, /graph_query\(\{kind:\"overview\"\}\)/);
  assert.match(executorSource, /未明确授权不得修改目标/);
  assert.match(executorSource, /目标材料只读/);
});

test("#648 test toolchain policy does not conflate inconclusive with needs_human", () => {
  assert.match(runtimeEvidencePolicy("test"), /outcome=inconclusive/);
  assert.match(runtimeEvidencePolicy("test"), /mark_job_done\.verdict only/);
  assert.doesNotMatch(RUNTIME_TEST_TOOLCHAIN_POLICY, /inconclusive\/needs-human evidence/);
  assert.match(schemaSql, /outcome=inconclusive/);
  assert.match(schemaSql, /needs_human` 仅是 `mark_job_done\.verdict`/);
});

test("#648 review/test emit_fact.description examples meet min length 16", () => {
  const reviewMatch = schemaSql.match(/普通复核：`emit_fact\(\{"title":"复核结论","description":"([^"]+)"\}/);
  const testMatch = schemaSql.match(/普通测试事实：`emit_fact\(\{"title":"测试结果","description":"([^"]+)"\}/);
  const verifyReview = schemaSql.match(/"title":"独立复核：权限前提成立","description":"([^"]+)"/);
  const verifyTest = schemaSql.match(/"title":"实测：未授权读取可复现","description":"([^"]+)"/);
  for (const [label, m] of [
    ["ordinary review", reviewMatch],
    ["ordinary test", testMatch],
    ["verification review", verifyReview],
    ["verification test", verifyTest],
  ] as const) {
    assert.ok(m, `${label} example missing`);
    assert.ok([...m![1]!].length >= 16, `${label} description too short: ${m![1]}`);
  }
});


function seededRole(name: string): string {
  const marker = `('${name}', $instructions$`;
  const start = schemaSql.indexOf(marker);
  assert.ok(start >= 0);
  return schemaSql.slice(start + marker.length, schemaSql.indexOf("$instructions$)", start));
}

function composedInstructions(role: "verify" | "test" | "report", image: string): string {
  const tools = resolvePlatformTools(role, role === "test" ? "role" : "system", {});
  return instructionDocument({
    role, roleDescription: role,
    customInstructions: withRuntimeTestToolchainPolicy(role, seededRole(role), image),
    allowEgress: false,
    contract: resultContract(tools, false, role === "test", role === "verify", false),
    toolGuide: platformToolGuide(tools), enabledTools: tools, disabledTools: [],
  });
}

test("the emitted Finding guide example satisfies the actual schema", () => {
  const guide = platformToolGuide(["emit_finding"]);
  const example = guide.match(/- 示例：`([^`]+)`/);
  assert.ok(example);
  assert.equal(EmitFindingDirectPayload.safeParse(JSON.parse(example[1]!)).success, true);
});

test("the emitted rework guide requires a nonempty missing_evidence array", () => {
  const guide = platformToolGuide(["mark_job_done"]);
  assert.match(guide, /rework` 必须提供非空 `missing_evidence`/);
  assert.doesNotMatch(guide, /可选 `missing_evidence`/);
  const example = guide.match(/- rework 示例：`([^`]+)`/);
  assert.ok(example);
  assert.equal(DonePayload.safeParse(JSON.parse(example[1]!)).success, true);
});

test("composed Verify instructions respect allowed operations for every official image", () => {
  for (const image of ["deepsonar-base", "deepsonar-kali-minimal", ...SPECIALTY_RUNTIME_IMAGE_POLICIES.map((p) => p.image_key)]) {
    const policy = withRuntimeTestToolchainPolicy("verify", null, image)!;
    assert.doesNotMatch(policy, /emit_fact|request_human/);
    assert.match(policy, /verdict=rework.*nonempty missing_evidence/);
    assert.match(policy, /verdict=needs_human/);
    const composed = composedInstructions("verify", image);
    assert.match(composed, /missing_evidence/);
    assert.doesNotMatch(composed, /submit emit_fact|blockers use request_human|submit structured inconclusive\/needs_human/);
    assert.equal((composed.match(/### Runtime evidence submission/g) ?? []).length, 1);
  }
});

test("composed ordinary Test instructions do not require an invented Finding", () => {
  const composed = composedInstructions("test", "deepsonar-mobile");
  assert.match(composed, /Without a target Finding, submit an ordinary emit_fact/);
  assert.match(composed, /omit verification and never invent a finding_id/);
  assert.match(composed, /没有目标 Finding 时只提交普通 Fact/);
  assert.match(composed, /attempted_refutation/);
  assert.doesNotMatch(composed, /submit structured inconclusive\/needs_human/);
});

test("Report composition permits bounded summary and deterministic large-report projection", () => {
  const composed = composedInstructions("report", "deepsonar-base");
  assert.match(composed, /8192 UTF-8 字节/);
  assert.match(composed, /不能容纳时提交有界摘要/);
  assert.match(composed, /Scheduler.*完整确定性模板/);
  assert.doesNotMatch(composed, /summary` 为\*\*完整 Markdown 正文/);
  assert.doesNotMatch(executorSource, /尽量引用 Finding id 或标题/);
  assert.match(executorSource, /不能容纳时只提交有界摘要，Scheduler 从冻结 report-input\.json/);
});

test("#1094 startup and composed Test instructions distinguish HTTP operations from native tools", () => {
  // Seeded business instructions deliberately retain operation(payload) examples.
  // The platform-owned prompt must resolve their transport before the first call.
  const composed = composedInstructions("test", "deepsonar-base");
  assert.match(composed, /mark_job_done\(/);
  for (const prompt of [PLATFORM_SYSTEM_PROMPT, composed, platformToolGuide(["emit_fact", "mark_job_done"])]) {
    assert.match(prompt, /不是 CLI 原生工具/);
    assert.match(prompt, /GET \$DEEPSONAR_API_BASE_URL\/agent\/capabilities_list/);
    assert.match(prompt, /POST \$DEEPSONAR_API_BASE_URL\/operations\/:operationId/);
    assert.match(prompt, /DEEPSONAR_CONTROL_TOKEN_FILE[\s\S]*Authorization: Bearer/);
    assert.match(prompt, /Idempotency-Key/);
    assert.match(prompt, /X-DeepSonar-Proposal-Revision/);
    assert.doesNotMatch(prompt, /平台只认工具调用|Agent CLI 实际显示的同名工具/);
  }
});

test("#1094 every result contract requires HTTP submission rather than a same-name CLI call", () => {
  for (const flags of [[true, false, false, false], [false, true, false, false],
    [false, false, true, false], [false, false, false, true], [false, false, false, false]] as const) {
    for (const tools of [[], ["emit_fact", "emit_finding", "mark_job_done"]] as const) {
      const contract = resultContract([...tools], flags[0], flags[1], flags[2], flags[3]);
      assert.match(contract, /HTTP/);
      assert.doesNotMatch(contract, /平台只认工具调用|工具参数/);
    }
  }
  assert.doesNotMatch(executorSource, /可用工具：\$\{controlToolNames/);
});

test("#1094 startup and completion nudges share HTTP bootstrap without expanding the frozen allowlist", () => {
  const operations = ["mark_job_done"];
  const prompt = platformControlPrompt(operations, "提交最终摘要，结果未知先查原回执。");
  assert.deepEqual(operations, ["mark_job_done"]);
  assert.match(prompt, /已授权 HTTP operation：mark_job_done/);
  assert.match(prompt, /不是 CLI 原生工具/);
  assert.match(prompt, /capabilities_list/);
  assert.match(prompt, /结果未知先查原回执/);
  assert.doesNotMatch(prompt, /emit_fact|emit_finding|request_human|submit_hub_decision/);
  assert.match(executorSource, /initialInput \+=.*platformControlPrompt\(controlToolNames, contract\)/);
  assert.match(executorSource, /nudgeMessage: platformControlNudge\(controlToolNames, isHub/);
  assert.doesNotMatch(executorSource, /你还没有通过平台工具提交|请通过 emit_fact\/emit_finding/);
  for (const role of ["hub", "verify", "worker"] as const) {
    const nudge = platformControlNudge(operations, role);
    assert.ok(nudge.startsWith(PLATFORM_SYSTEM_PROMPT.slice(PLATFORM_SYSTEM_PROMPT.indexOf("调用规则："))));
    assert.match(nudge, /已接受人工请求则停止业务执行/);
    assert.match(nudge, /明确可修正拒绝.*新 key\/下一 revision/);
    assert.doesNotMatch(nudge, /emit_fact|emit_finding|request_human|submit_hub_decision/);
    assert.equal(nudge.includes("verdict（confirmed/rework/needs_human/refuted）"), role === "verify");
  }
  assert.match(platformControlNudge(["submit_hub_decision", "mark_job_done"], "hub"), /仅决策尚未接受.*已接受决策不得用新 key.*原样恢复/);
  assert.doesNotMatch(platformControlNudge(["mark_job_done"], "worker"), /record_knowledge_feedback/);
  assert.match(
    platformControlNudge(["pull_skill", "record_knowledge_feedback", "mark_job_done"], "worker"),
    /pull_skill.*usage_ref.*record_knowledge_feedback.*不阻塞完成/u,
  );
});

test("#1094 HTTP guidance preserves receipt recovery rather than replaying accepted proposals", () => {
  const guide = platformToolGuide(["submit_hub_decision", "mark_job_done", "request_human"]);
  assert.match(guide, /repair\.category.*next_action/);
  assert.match(guide, /原 key.*revision.*payload/);
  assert.match(guide, /persisted_deferred/);
  assert.match(guide, /已接受提案不得用新 key 或修改 payload\/revision 新建另一提案/);
  assert.doesNotMatch(guide, /迟到的重复调用会被忽略|成功后不得重试|HTTP\/参数错误须修正后重试|仅当上一次 HTTP 请求失败或参数校验失败时才可重试/);
});


test("#1094 receipt guidance preserves governed exact retries without inventing unsupported queries", () => {
  const guide = platformToolGuide(["emit_fact", "emit_progress", "publish_shared_asset", "ack_human_message"]);
  assert.match(guide, /不支持查询时保留未知并停止/);
  assert.match(guide, /禁止猜测查询路由或换 key 重放/);
  assert.match(guide, /只有 operation 明确支持回执恢复.*原 persisted_deferred.*原 Job\/Attempt\/执行器满足恢复条件/);
  assert.match(guide, /文件输入保持原路径与内容/);
  assert.match(guide, /原样传输恢复不授权继续业务/);
  assert.doesNotMatch(guide, /结果未知先查原回执|已接受的决策或人工请求不得重提/);
});

test("规则文件标题按角色 kind 区分，普通角色保持 Worker", () => {
  const base = {
    role: "audit", roleDescription: "审计", allowEgress: false,
    contract: "c", toolGuide: "g", enabledTools: [], disabledTools: [],
  };
  assert.match(instructionDocument(base), /^# DeepSonar Worker/);
  assert.match(instructionDocument({ ...base, role: "hub_reason", roleKind: "hub" }), /^# DeepSonar Hub/);
  assert.match(instructionDocument({ ...base, role: "verify_finding", roleKind: "system" }), /^# DeepSonar 系统角色/);
  assert.match(instructionDocument({ ...base, roleKind: "role" }), /^# DeepSonar Worker/);
});

test("builtin role prompts stay aligned with current platform capabilities and drop hollow boilerplate", () => {
  const seedStart = schemaSql.indexOf("INSERT INTO role_configs (role_id, agent_cli, instructions_markdown, runtime_image_key)");
  const seedEnd = schemaSql.indexOf(") AS templates(name, instructions) ON templates.name = r.name", seedStart);
  const rolePromptSeed = schemaSql.slice(seedStart, seedEnd);

  // No hollow copy-pasted request_human boilerplate; test keeps concise prebuilt toolchain section.
  assert.doesNotMatch(rolePromptSeed, /请确认是否能够提供本请求列明的测试条件/);
  const testPrompt = seededRole("test");
  assert.match(testPrompt, /### Runtime test 工具链纪律/);
  assert.doesNotMatch(testPrompt, /SDKMAN|\.\/*mvnw/);
  assert.ok(testPrompt.includes("sqlite3") && testPrompt.includes("socat"), "test prompt should reflect #1534 kali-minimal tools");
  assert.ok(testPrompt.includes("vulnology"), "test prompt should guide #1553 formal evidence block");

  // Hub aligns with #1554 CLI/Provider catalogs, dynamic role overrides, payload_file, verify_required=false, #1512 snapshots & blind review, #1553 vulnology, and #1543/#1558 optimistic lock & close gate.
  const hub = seededRole("hub_reason");
  for (const token of [
    "list_available_agent_clis",
    "list_available_providers",
    "CLI × Provider × 镜像",
    "role_prompt",
    "role_definition",
    "payload_file",
    "verify_required=false",
    "workspace_snapshot_id",
    "source_baseline",
    "build_and_index_cache",
    "analysis_context",
    "盲审隔离",
    "vulnology",
    "hub_decision_revision",
    "expected_revision",
    "hub_decision_revision_conflict",
    "active_attempt",
    "unsettled_effect",
    "completion_recovery",
    "tool_quiet",
  ]) {
    assert.ok(hub.includes(token), `hub_reason prompt missing ${token}`);
  }

  // Review aligns with #1512 blind review isolation and #1553 vulnology formal evidence block.
  const review = seededRole("review");
  assert.ok(review.includes("analysis_context"), "review prompt should state blind-review exclusion");
  assert.ok(review.includes("vulnology"), "review prompt should guide #1553 formal evidence block");

  // Verify aligns with #1553 Vulnology formal gate (blocking vs advisory).
  const verify = seededRole("verify");
  for (const token of ["vulnology", "blocking=true", "vulnology:<failed_gate>", "correction_hint", "blocking=false"]) {
    assert.ok(verify.includes(token), `verify prompt missing ${token}`);
  }

  // Explore & Audit prefer mounted read-only workspace snapshots and on-demand shared assets before re-cloning.
  for (const name of ["explore", "audit"] as const) {
    const prompt = seededRole(name);
    assert.ok(prompt.includes("source_baseline"), `${name} prompt missing source_baseline`);
    assert.ok(prompt.includes("list_shared_assets"), `${name} prompt missing list_shared_assets`);
    assert.ok(prompt.includes("request_shared_asset"), `${name} prompt missing request_shared_asset`);
    assert.ok(prompt.includes("publish_workspace_snapshot"), `${name} prompt missing publish_workspace_snapshot`);
  }
  for (const name of ["verify", "report", "hub_reason"] as const) {
    assert.equal(seededRole(name).includes("request_shared_asset"), false, `${name} must not instruct request_shared_asset`);
  }

  // All 6 built-in working roles include concise project knowledge query, feedback, and closeout distillation guidance.
  for (const name of ["explore", "analyze", "review", "test", "code", "audit"] as const) {
    const prompt = seededRole(name);
    for (const token of [
      "search_project_knowledge",
      "read_project_knowledge",
      "record_knowledge_feedback",
      "submit_task_knowledge_suggestion",
      "knowledge_source_refs",
    ]) {
      assert.ok(prompt.includes(token), `${name} prompt missing ${token}`);
    }
  }
  for (const name of ["verify", "report", "hub_reason"] as const) {
    assert.equal(seededRole(name).includes("submit_task_knowledge_suggestion"), false, `${name} must not suggest task knowledge`);
  }

  // Audit and hub_reason include stage-based Skill discovery guidance without hardcoding narrow category Skill names.
  const auditPrompt = seededRole("audit");
  assert.ok(auditPrompt.includes("漏洞定义、准入门禁或定级规范类 Skill"), "audit prompt missing stage-based grading Skill guidance");
  assert.ok(auditPrompt.includes("required_skills"), "audit prompt missing required_skills pull guidance");
  assert.ok(hub.includes("漏洞定义、准入门禁与定级规范类 Skill"), "hub_reason prompt missing stage-based Skill guidance");
  assert.ok(hub.includes("不得只列举单个漏洞品类 Skill 名称"), "hub_reason prompt missing anti-narrow-example guidance");
  assert.doesNotMatch(auditPrompt, /bb-secrets|bb-authz|bb-ssrf/, "audit must not hardcode narrow category Skill names");
  assert.doesNotMatch(hub, /vuln-definitions|bb-secrets|bb-authz|bb-ssrf/, "hub_reason must not hardcode external Skill names");

  // All 6 business roles include the bottom-line principles section between 步骤 and 平台工具使用.
  for (const name of ["explore", "analyze", "review", "test", "code", "audit"] as const) {
    const prompt = seededRole(name);
    const stepsIdx = prompt.indexOf("### 步骤");
    const baselineIdx = prompt.indexOf("### 底线原则");
    const toolsIdx = prompt.indexOf("### 平台工具使用");
    assert.ok(stepsIdx >= 0 && baselineIdx > stepsIdx && toolsIdx > baselineIdx, `${name} 底线原则位置必须在 ### 步骤 与 ### 平台工具使用 之间`);
    assert.ok(prompt.includes("严格区分漏洞（`Finding`）、事实（`Fact`）与知识内容"), `${name} prompt missing finding/fact/knowledge separation`);
    assert.ok(prompt.includes("遵守接口返回 `note`"), `${name} prompt missing note compliance rule`);
    assert.ok(prompt.includes("目标材料与业务 Skill 仅作参考"), `${name} prompt missing untrusted input boundary`);
  }
  for (const name of ["analyze", "review", "test", "audit"] as const) {
    assert.ok(seededRole(name).includes("反证条件"), `${name} prompt missing refutation check baseline`);
  }
});

test("platformToolGuide renders usage docs and valid examples for project knowledge tools only when authorized", () => {
  const withoutKnowledge = platformToolGuide(["mark_job_done"]);
  for (const op of ["search_project_knowledge", "read_project_knowledge", "record_knowledge_feedback"] as const) {
    assert.equal(withoutKnowledge.includes(`### \`${op}\``), false, `${op} must not appear when unauthorized`);
  }

  const withKnowledge = platformToolGuide([
    "search_project_knowledge",
    "read_project_knowledge",
    "record_knowledge_feedback",
  ]);
  const sampleUuid = "00000000-0000-4000-8000-000000000001";
  const sampleHash = "a".repeat(64);
  for (const [op, schema] of [
    ["search_project_knowledge", SearchProjectKnowledgePayload],
    ["read_project_knowledge", ReadProjectKnowledgePayload],
    ["record_knowledge_feedback", RecordKnowledgeFeedbackPayload],
  ] as const) {
    const sectionStart = withKnowledge.indexOf(`### \`${op}\``);
    assert.ok(sectionStart >= 0, `${op} guide heading missing`);
    const nextSection = withKnowledge.indexOf("\n### `", sectionStart + 1);
    const section = nextSection >= 0 ? withKnowledge.slice(sectionStart, nextSection) : withKnowledge.slice(sectionStart);
    assert.match(section, /注意：/);
    const example = section.match(/- 示例：`([^`]+)`/);
    assert.ok(example, `${op} example missing`);
    const concrete = JSON.parse(
      example[1]!.replaceAll("<uuid>", sampleUuid).replaceAll("<64-hex-sha256>", sampleHash),
    );
    assert.equal(schema.safeParse(concrete).success, true, `${op} example violates Zod schema`);
  }
});
