import assert from "node:assert/strict";
import test from "node:test";
import {
  BUILTIN_ROLE_INSTRUCTIONS,
  BUILTIN_ROLE_INSTRUCTION_SHA256,
  BUILTIN_ROLE_NAMES,
  HISTORICAL_BUILTIN_INSTRUCTION_SHA256_BY_SCHEMA_VERSION,
  getBuiltinRoleInstructions,
  sha256InstructionText,
} from "./builtin-instructions.js";
import {
  composeLayerInstructions,
  hasBuiltinInstructionsUpdate,
  hasCustomInstructions,
  parseInstructionsMode,
  resolveBuiltinBaselineStatus,
  resolveRoleEffectiveInstructions,
  validateImportedAcknowledgedBuiltin,
} from "./instructions-composition.js";

test("builtin instructions cover all 10 roles with required contract markers and exact v106 hashes", () => {
  assert.equal(BUILTIN_ROLE_NAMES.length, 10);
  for (const roleName of BUILTIN_ROLE_NAMES) {
    const body = BUILTIN_ROLE_INSTRUCTIONS[roleName];
    assert.ok(body.length >= 200, `${roleName} baseline prompt too short`);
    assert.ok(body.includes("### 长期职责"), `${roleName} missing 长期职责`);
    assert.ok(body.includes("### 平台工具使用"), `${roleName} missing 平台工具使用`);
    assert.ok(body.includes("mark_job_done"), `${roleName} missing mark_job_done`);
    assert.ok(body.includes("「动态系统工具与结果契约」"), `${roleName} missing dynamic contract pointer`);
    assert.equal(
      BUILTIN_ROLE_INSTRUCTION_SHA256[roleName],
      sha256InstructionText(body),
      `${roleName} sha256 mismatch`,
    );
    if (roleName === "goal_dispatcher") {
      // v106 历史基线保持不可变；v109 将「目标自动补位/补位」统一为「目标驱动/派发」。
      assert.equal(
        HISTORICAL_BUILTIN_INSTRUCTION_SHA256_BY_SCHEMA_VERSION[106]?.goal_dispatcher,
        "c36343fb2d83e11914a2c06b5d6a9a5ad0f8825ccce3320f742ab2e1631daf0e",
      );
      assert.notEqual(
        HISTORICAL_BUILTIN_INSTRUCTION_SHA256_BY_SCHEMA_VERSION[106]?.goal_dispatcher,
        BUILTIN_ROLE_INSTRUCTION_SHA256.goal_dispatcher,
      );
      assert.doesNotMatch(body, /补位/u);
    } else if (roleName === "report") {
      // #2011 阶段 1 更新 report 内置提示词为三主栏 + 文末附录口径；v106 历史哈希保持不可变。
      assert.notEqual(
        HISTORICAL_BUILTIN_INSTRUCTION_SHA256_BY_SCHEMA_VERSION[106]?.report,
        BUILTIN_ROLE_INSTRUCTION_SHA256.report,
        "report should diverge from v106 after #2011 3-section + appendix contract",
      );
      assert.match(body, /## 附录：未展开记录汇总/);
    } else if (roleName === "verify") {
      // #1979 补充 verify 形式化验证状态核对口径；v106 历史哈希保持不可变。
      assert.notEqual(
        HISTORICAL_BUILTIN_INSTRUCTION_SHA256_BY_SCHEMA_VERSION[106]?.verify,
        BUILTIN_ROLE_INSTRUCTION_SHA256.verify,
        "verify should diverge from v106 after #1979 vulnology guidance",
      );
      assert.match(body, /skipped_no_request/);
    } else {
      // 7 个允许调用 request_human 的内置角色补充了可选 openui_form 引导；v106 历史哈希保持不可变。
      assert.notEqual(
        HISTORICAL_BUILTIN_INSTRUCTION_SHA256_BY_SCHEMA_VERSION[106]?.[roleName],
        BUILTIN_ROLE_INSTRUCTION_SHA256[roleName],
        `${roleName} should diverge from v106 after adding openui_form guidance`,
      );
      assert.match(body, /openui_form/);
      assert.match(body, /InterventionForm/);
    }
  }
  for (const version of [103, 104, 105, 106] as const) {
    const table = HISTORICAL_BUILTIN_INSTRUCTION_SHA256_BY_SCHEMA_VERSION[version];
    assert.ok(table, `missing historical table for schema v${version}`);
    for (const roleName of BUILTIN_ROLE_NAMES) {
      assert.match(table[roleName], /^[0-9a-f]{64}$/u, `invalid sha256 for v${version}.${roleName}`);
    }
  }
  // v103 === v104, v104 -> v105 all 10 changed, v105 -> v106 7 changed.
  assert.deepEqual(
    HISTORICAL_BUILTIN_INSTRUCTION_SHA256_BY_SCHEMA_VERSION[103],
    HISTORICAL_BUILTIN_INSTRUCTION_SHA256_BY_SCHEMA_VERSION[104],
  );
  const changed105To106 = BUILTIN_ROLE_NAMES.filter(
    (name) =>
      HISTORICAL_BUILTIN_INSTRUCTION_SHA256_BY_SCHEMA_VERSION[105][name]
      !== HISTORICAL_BUILTIN_INSTRUCTION_SHA256_BY_SCHEMA_VERSION[106][name],
  );
  assert.equal(changed105To106.length, 7);
});

test("getBuiltinRoleInstructions returns null for non-builtin or unknown roles", () => {
  assert.equal(getBuiltinRoleInstructions("explore", false), null);
  assert.equal(getBuiltinRoleInstructions("custom_scanner", true), null);
  assert.equal(getBuiltinRoleInstructions("custom_scanner", false), null);
  const explore = getBuiltinRoleInstructions("explore", true);
  assert.ok(explore);
  assert.equal(explore.roleName, "explore");
  assert.equal(explore.markdown, BUILTIN_ROLE_INSTRUCTIONS.explore);
  assert.equal(explore.sha256, BUILTIN_ROLE_INSTRUCTION_SHA256.explore);
});

test("resolveRoleEffectiveInstructions enforces the full global x project composition matrix", () => {
  const builtin = BUILTIN_ROLE_INSTRUCTIONS.audit;
  const builtinSha = BUILTIN_ROLE_INSTRUCTION_SHA256.audit;

  const cases: Array<{
    name: string;
    globalConfig: { instructions_mode?: string | null; instructions_markdown?: string | null } | null;
    projectConfig: { instructions_mode?: string | null; instructions_markdown?: string | null } | null;
    expectedGlobal: string | null;
    expectedEffective: string | null;
  }> = [
    {
      name: "global unset + project unset -> builtin",
      globalConfig: null,
      projectConfig: null,
      expectedGlobal: builtin,
      expectedEffective: builtin,
    },
    {
      name: "global append(empty) + project unset -> builtin",
      globalConfig: { instructions_mode: "append", instructions_markdown: "   " },
      projectConfig: null,
      expectedGlobal: builtin,
      expectedEffective: builtin,
    },
    {
      name: "global append(G) + project unset -> builtin + G",
      globalConfig: { instructions_mode: "append", instructions_markdown: "G" },
      projectConfig: null,
      expectedGlobal: `${builtin}\n\nG`,
      expectedEffective: `${builtin}\n\nG`,
    },
    {
      name: "global replace(G) + project unset -> G",
      globalConfig: { instructions_mode: "replace", instructions_markdown: "G" },
      projectConfig: null,
      expectedGlobal: "G",
      expectedEffective: "G",
    },
    {
      name: "global append(empty) + project append(P) -> builtin + P",
      globalConfig: { instructions_mode: "append", instructions_markdown: null },
      projectConfig: { instructions_mode: "append", instructions_markdown: "P" },
      expectedGlobal: builtin,
      expectedEffective: `${builtin}\n\nP`,
    },
    {
      name: "global append(G) + project append(P) -> builtin + G + P",
      globalConfig: { instructions_mode: "append", instructions_markdown: "G" },
      projectConfig: { instructions_mode: "append", instructions_markdown: "P" },
      expectedGlobal: `${builtin}\n\nG`,
      expectedEffective: `${builtin}\n\nG\n\nP`,
    },
    {
      name: "global replace(G) + project append(P) -> G + P",
      globalConfig: { instructions_mode: "replace", instructions_markdown: "G" },
      projectConfig: { instructions_mode: "append", instructions_markdown: "P" },
      expectedGlobal: "G",
      expectedEffective: "G\n\nP",
    },
    {
      name: "global append(G) + project append(empty) -> keeps globalEffective",
      globalConfig: { instructions_mode: "append", instructions_markdown: "G" },
      projectConfig: { instructions_mode: "append", instructions_markdown: "" },
      expectedGlobal: `${builtin}\n\nG`,
      expectedEffective: `${builtin}\n\nG`,
    },
    {
      name: "global replace(G) + project append(empty) -> keeps globalEffective",
      globalConfig: { instructions_mode: "replace", instructions_markdown: "G" },
      projectConfig: { instructions_mode: "append", instructions_markdown: null },
      expectedGlobal: "G",
      expectedEffective: "G",
    },
    {
      name: "global append(G) + project replace(P) -> P",
      globalConfig: { instructions_mode: "append", instructions_markdown: "G" },
      projectConfig: { instructions_mode: "replace", instructions_markdown: "P" },
      expectedGlobal: `${builtin}\n\nG`,
      expectedEffective: "P",
    },
    {
      name: "global replace(G) + project replace(P) -> P",
      globalConfig: { instructions_mode: "replace", instructions_markdown: "G" },
      projectConfig: { instructions_mode: "replace", instructions_markdown: "P" },
      expectedGlobal: "G",
      expectedEffective: "P",
    },
  ];

  for (const item of cases) {
    const resolved = resolveRoleEffectiveInstructions({
      roleName: "audit",
      isBuiltin: true,
      globalConfig: item.globalConfig,
      projectConfig: item.projectConfig,
    });
    assert.equal(resolved.builtinMarkdown, builtin, item.name);
    assert.equal(resolved.builtinSha256, builtinSha, item.name);
    assert.equal(resolved.globalEffective, item.expectedGlobal, item.name);
    assert.equal(resolved.effective, item.expectedEffective, item.name);
  }
});

test("non-builtin roles have no platform baseline and never raise builtin update notices", () => {
  const resolved = resolveRoleEffectiveInstructions({
    roleName: "custom_role",
    isBuiltin: false,
    globalConfig: { instructions_mode: "append", instructions_markdown: "G" },
    projectConfig: { instructions_mode: "append", instructions_markdown: "P" },
  });
  assert.equal(resolved.builtinMarkdown, null);
  assert.equal(resolved.builtinSha256, null);
  assert.equal(resolved.globalEffective, "G");
  assert.equal(resolved.effective, "G\n\nP");
  assert.equal(
    hasBuiltinInstructionsUpdate({
      isBuiltin: false,
      roleName: "explore",
      instructionsMode: "replace",
      instructionsMarkdown: "override",
      acknowledgedBuiltinSha256: null,
    }),
    false,
  );
});

test("hasBuiltinInstructionsUpdate stays silent for uncustomized append rows and notifies customized drift", () => {
  const currentSha = BUILTIN_ROLE_INSTRUCTION_SHA256.explore;
  assert.equal(parseInstructionsMode("replace"), "replace");
  assert.equal(parseInstructionsMode("append"), "append");
  assert.equal(parseInstructionsMode(null), "append");
  assert.equal(hasCustomInstructions("append", "   "), false);
  assert.equal(hasCustomInstructions("append", "extra rule"), true);
  assert.equal(hasCustomInstructions("replace", ""), true);
  assert.equal(composeLayerInstructions("base\r\n", { instructions_mode: "append", instructions_markdown: "  add\r\n" }), "base\n\nadd");

  // Uncustomized append row never raises notice even if acknowledged sha is stale/null.
  assert.equal(
    hasBuiltinInstructionsUpdate({
      isBuiltin: true,
      roleName: "explore",
      instructionsMode: "append",
      instructionsMarkdown: null,
      acknowledgedBuiltinSha256: "stale",
    }),
    false,
  );
  // Customized append row with NULL acknowledged sha is "unacknowledged" (NOT "updated").
  assert.equal(
    resolveBuiltinBaselineStatus({
      isBuiltin: true,
      roleName: "explore",
      instructionsMode: "append",
      instructionsMarkdown: "team rule",
      acknowledgedBuiltinSha256: null,
    }),
    "unacknowledged",
  );
  assert.equal(
    hasBuiltinInstructionsUpdate({
      isBuiltin: true,
      roleName: "explore",
      instructionsMode: "append",
      instructionsMarkdown: "team rule",
      acknowledgedBuiltinSha256: null,
    }),
    false,
  );
  assert.equal(
    resolveBuiltinBaselineStatus({
      isBuiltin: true,
      roleName: "explore",
      instructionsMode: "append",
      instructionsMarkdown: "team rule",
      acknowledgedBuiltinSha256: currentSha,
    }),
    "current",
  );
  assert.equal(
    hasBuiltinInstructionsUpdate({
      isBuiltin: true,
      roleName: "explore",
      instructionsMode: "append",
      instructionsMarkdown: "team rule",
      acknowledgedBuiltinSha256: currentSha,
    }),
    false,
  );
  // Replace row raises "updated" when known sha differs, clears when acknowledged.
  assert.equal(
    resolveBuiltinBaselineStatus({
      isBuiltin: true,
      roleName: "explore",
      instructionsMode: "replace",
      instructionsMarkdown: "custom full prompt",
      acknowledgedBuiltinSha256: "0".repeat(64),
    }),
    "updated",
  );
  assert.equal(
    hasBuiltinInstructionsUpdate({
      isBuiltin: true,
      roleName: "explore",
      instructionsMode: "replace",
      instructionsMarkdown: "custom full prompt",
      acknowledgedBuiltinSha256: "0".repeat(64),
    }),
    true,
  );
  assert.equal(
    hasBuiltinInstructionsUpdate({
      isBuiltin: true,
      roleName: "explore",
      instructionsMode: "replace",
      instructionsMarkdown: "custom full prompt",
      acknowledgedBuiltinSha256: currentSha,
    }),
    false,
  );
});

test("validateImportedAcknowledgedBuiltin requires paired consistent sha256 and markdown", () => {
  assert.deepEqual(validateImportedAcknowledgedBuiltin("explore", null, null), { sha256: null, markdown: null });
  assert.deepEqual(validateImportedAcknowledgedBuiltin("explore", undefined, undefined), { sha256: null, markdown: null });
  const md = "historical baseline body\r\nline 2";
  const sha = sha256InstructionText(md);
  assert.deepEqual(validateImportedAcknowledgedBuiltin("explore", sha, md), { sha256: sha, markdown: md });
  assert.throws(() => validateImportedAcknowledgedBuiltin("explore", sha, null), /必须同时存在或同时为空/u);
  assert.throws(() => validateImportedAcknowledgedBuiltin("explore", null, md), /必须同时存在或同时为空/u);
  assert.throws(() => validateImportedAcknowledgedBuiltin("explore", "bad-sha", md), /64 位小写十六进制/u);
  assert.throws(() => validateImportedAcknowledgedBuiltin("explore", "0".repeat(64), md), /摘要不一致/u);
});
