import assert from "node:assert/strict";
import test from "node:test";
import {
  HUMAN_OPENUI_FORM_MAX_CHARS,
  HumanPayload,
  formatHumanOpenUIFormReply,
  missingRequiredHumanFormFields,
  validateHumanOpenUIFormSource,
} from "./index.js";

const VALID_FORM = `root = InterventionForm("确认出站 SSRF 验证范围", "发现 Webhook 回调地址可访问内网元数据端点，请确认是否继续验证。", "high", [ctx, decision, checks, credRef, notice])
ctx = ContextBrief("上下文摘要", [{label: "目标接口", value: "POST /api/webhooks/test"}, {label: "当前影响", value: "疑似可读取实例元数据"}])
decision = DecisionChoice("scope_action", "选择下一步动作", true, "仅在已授权范围内执行。", [{value: "readonly_check", label: "只读确认连通性", description: "仅发送无害探测请求", recommended: true}, {value: "skip_verify", label: "暂不自动验证"}])
checks = ChecklistConfirm("preconditions", "已核实前置条件", true, "请全部勾选后继续。", [{value: "owner_ack", label: "已通知业务接口负责人"}, {value: "non_prod", label: "目标为授权测试环境"}])
credRef = TextInput("credential_ref", "受管凭据引用名称", false, "例如 vault/staging-webhook-ref", false, 120)
notice = RiskNotice("warn", "安全边界", "禁止在回复中粘贴明文密钥、密码或 Token。")`;

const BASE_HUMAN = {
  reason: "Need authorization decision before running SSRF verification probe.",
  guidance: {
    question: "Which verification scope should be used?",
    required_action: "Choose an option and confirm preconditions within the authorized scope.",
    reply_instructions: "Submit the structured form or reply with decision and credential reference name.",
    after_reply: "Scheduler checks scope and continues or stops safely.",
  },
  subject: { type: "platform_blocker" as const, kind: "high_risk_action" as const },
};

test("validateHumanOpenUIFormSource accepts valid form and extracts fields", () => {
  const result = validateHumanOpenUIFormSource(VALID_FORM);
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.rootName, "InterventionForm");
  assert.deepEqual(
    result.fields.map((f) => [f.kind, f.name, f.required]),
    [
      ["decision", "scope_action", true],
      ["checklist", "preconditions", true],
      ["text", "credential_ref", false],
    ],
  );
  const missing = missingRequiredHumanFormFields(result.fields, { scope_action: "readonly_check" });
  assert.deepEqual(missing.map((f) => f.name), ["preconditions"]);
  const formatted = formatHumanOpenUIFormReply(result.fields, {
    scope_action: "readonly_check",
    preconditions: ["owner_ack", "non_prod"],
    credential_ref: "vault/staging-webhook-ref",
  });
  assert.equal(
    formatted,
    [
      "【结构化人工回复】",
      "- 选择下一步动作：只读确认连通性（readonly_check）",
      "- 已核实前置条件：已通知业务接口负责人、目标为授权测试环境",
      "- 受管凭据引用名称：vault/staging-webhook-ref",
    ].join("\n"),
  );
});

test("validateHumanOpenUIFormSource rejects invalid root, missing fields, duplicates, oversized, and plaintext secrets", () => {
  assert.equal(validateHumanOpenUIFormSource("   ").ok, false);

  const oversized = `root = InterventionForm("标题", "${"a".repeat(HUMAN_OPENUI_FORM_MAX_CHARS + 10)}", "low", [ctx])\nctx = ContextBrief("x", [{label: "a", value: "b"}])`;
  const sizeRes = validateHumanOpenUIFormSource(oversized);
  assert.equal(sizeRes.ok, false);
  if (!sizeRes.ok) assert.ok(sizeRes.errors.some((e) => e.code === "size-limit"));

  const wrongRoot = `root = RiskNotice("warn", "警告", "不能作为根节点")`;
  const rootRes = validateHumanOpenUIFormSource(wrongRoot);
  assert.equal(rootRes.ok, false);
  if (!rootRes.ok) assert.ok(rootRes.errors.some((e) => e.code === "invalid-root" || e.code === "no-root"));

  const noField = `root = InterventionForm("标题", "摘要", "low", [notice])\nnotice = RiskNotice("info", "提示", "仅展示")`;
  const noFieldRes = validateHumanOpenUIFormSource(noField);
  assert.equal(noFieldRes.ok, false);
  if (!noFieldRes.ok) assert.ok(noFieldRes.errors.some((e) => e.code === "no-interactive-field"));

  const duplicate = `root = InterventionForm("标题", "摘要", "low", [a, b])\na = TextInput("note", "备注1", false, "", false, 100)\nb = TextInput("note", "备注2", false, "", false, 100)`;
  const dupRes = validateHumanOpenUIFormSource(duplicate);
  assert.equal(dupRes.ok, false);
  if (!dupRes.ok) assert.ok(dupRes.errors.some((e) => e.code === "duplicate-field"));

  for (const secretForm of [
    `root = InterventionForm("标题", "摘要", "high", [f])\nf = TextInput("api_key", "API Key", true, "", false, 120)`,
    `root = InterventionForm("标题", "摘要", "high", [f])\nf = TextInput("db_password", "数据库密码", true, "", false, 120)`,
    `root = InterventionForm("标题", "摘要", "high", [f])\nf = TextInput("credential_ref", "请直接粘贴明文密钥", true, "", false, 120)`,
  ]) {
    const secretRes = validateHumanOpenUIFormSource(secretForm);
    assert.equal(secretRes.ok, false);
    if (!secretRes.ok) assert.ok(secretRes.errors.some((e) => e.code === "secret-input-forbidden"));
  }
});

test("HumanPayload validates optional openui_form and rejects invalid source on openui_form path", () => {
  assert.equal(HumanPayload.safeParse({ ...BASE_HUMAN }).success, true);
  assert.equal(HumanPayload.safeParse({ ...BASE_HUMAN, openui_form: VALID_FORM }).success, true);

  const bad = HumanPayload.safeParse({
    ...BASE_HUMAN,
    openui_form: `root = InterventionForm("标题", "摘要", "high", [f])\nf = TextInput("api_key", "API Key", true, "", false, 120)`,
  });
  assert.equal(bad.success, false);
  if (!bad.success) {
    assert.ok(bad.error.issues.some((issue) => issue.path[0] === "openui_form"));
  }
});
