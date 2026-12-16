import assert from "node:assert/strict";
import test from "node:test";
import { HubDecisionPayload, HubDecisionPayloadFile, repairFeedbackFromZodIssues } from "@deepsonar/shared-types";

const rootId = "8b82371b-8e33-447f-98f9-013208f714c5";

test("HubDecisionPayloadFile accepts safe relative workspace paths", () => {
  assert.equal(HubDecisionPayloadFile.safeParse("hub_decision_payload.json").success, true);
  assert.equal(HubDecisionPayloadFile.safeParse("dir/decision.json").success, true);
});

test("HubDecisionPayloadFile rejects traversal and absolute paths", () => {
  assert.equal(HubDecisionPayloadFile.safeParse("../etc/passwd").success, false);
  assert.equal(HubDecisionPayloadFile.safeParse("/workspace/x.json").success, false);
  assert.equal(HubDecisionPayloadFile.safeParse("..\\x.json").success, false);
});

test("HubDecisionPayload accepts payload_file alone (tool_use truncation bypass)", () => {
  const parsed = HubDecisionPayload.safeParse({ payload_file: "hub_decision_payload.json" });
  assert.equal(parsed.success, true);
});

test("HubDecisionPayload rejects mixing payload_file with expected_revision and emits actionable RepairFeedback", () => {
  const raw = {
    payload_file: "example.json",
    expected_revision: "hrev:0000000000000000",
  };
  const parsed = HubDecisionPayload.safeParse(raw);
  assert.equal(parsed.success, false);
  if (parsed.success) return;
  assert.deepEqual(parsed.error.issues[0]?.path, ["expected_revision"]);
  const repair = repairFeedbackFromZodIssues({
    operation: "submit_hub_decision",
    code: "invalid_payload",
    issues: parsed.error.issues,
    rawInput: raw,
    idempotency_key: "00000000-0000-4000-8000-000000000165",
  });
  assert.equal(repair.category, "model_correctable");
  assert.equal(repair.code, "invalid_payload");
  assert.equal(repair.path, "expected_revision");
  assert.deepEqual(repair.expected, {
    kind: "payload_file_exclusive",
    allowed_top_level_fields: ["payload_file"],
    move_inside_file: "expected_revision",
  });
  assert.match(repair.message, /payload_file/);
  assert.match(repair.message, /expected_revision/);
  assert.match(String(repair.next_action), /payload_file/);
  assert.match(String(repair.next_action), /expected_revision/);
  assert.match(String(repair.next_action), /先前.*未知.*停止.*重放/);
  assert.doesNotMatch(`${repair.message} ${repair.next_action}`, /后重试|使用新的 Idempotency-Key|重新提交/);
  assert.equal(JSON.stringify(repair).includes("hrev:0000000000000000"), false);
});

test("HubDecisionPayload rejects mixing payload_file with intents", () => {
  const parsed = HubDecisionPayload.safeParse({
    payload_file: "hub_decision_payload.json",
    intents: [
      {
        from: [rootId],
        role: "explore",
        description: "12345678",
        prompt: "p".repeat(40),
      },
    ],
  });
  assert.equal(parsed.success, false);
});

test("HubDecisionPayload still accepts normal intents and complete with expected_revision", () => {
  const rev = "hrev:0123456789abcdef";
  const parsed = HubDecisionPayload.safeParse({
    expected_revision: rev,
    intents: [
      {
        from: [rootId],
        role: "explore",
        description: "12345678",
        prompt: "p".repeat(40),
      },
    ],
  });
  assert.equal(parsed.success, true);
  assert.equal(parsed.success && parsed.data.expected_revision, rev);
  const complete = HubDecisionPayload.safeParse({
    expected_revision: rev,
    complete: {
      from: [rootId],
      description: "All scoped checks completed cleanly.",
    },
  });
  assert.equal(complete.success, true);
  assert.equal(complete.success && complete.data.expected_revision, rev);
});

test("HubDecisionPayload accepts a task-level role_prompt override", () => {
  const parsed = HubDecisionPayload.safeParse({
    intents: [{
      from: [rootId],
      role: "explore",
      description: "12345678",
      prompt: "p".repeat(40),
      role_prompt: "For this Job, prioritize the authenticated boundary and submit only new facts.",
    }],
  });
  assert.equal(parsed.success, true);
  assert.equal(parsed.success && parsed.data.intents?.[0]?.role_prompt?.startsWith("For this Job"), true);
  assert.equal(HubDecisionPayload.safeParse({
    intents: [{
      from: [rootId],
      role: "explore",
      description: "12345678",
      prompt: "p".repeat(40),
      role_prompt: "x".repeat(100_001),
    }],
  }).success, false);
});

test("HubIntentPayload accepts a marketplace runtime_image_key and rejects OCI references", () => {
  const withKey = HubDecisionPayload.safeParse({
    intents: [
      {
        from: [rootId],
        role: "test",
        description: "12345678",
        prompt: "p".repeat(40),
        runtime_image_key: "deepsonar-kali-minimal",
      },
    ],
  });
  assert.equal(withKey.success, true);
  for (const bad of [
    "ghcr.io/summersec/deepsonar-base:latest",
    "deepsonar-base@sha256:" + "a".repeat(64),
    "Deepsonar-Base",
    "a",
    "deepsonar_base",
  ]) {
    const parsed = HubDecisionPayload.safeParse({
      intents: [
        {
          from: [rootId],
          role: "test",
          description: "12345678",
          prompt: "p".repeat(40),
          runtime_image_key: bad,
        },
      ],
    });
    assert.equal(parsed.success, false, `must reject ${bad}`);
  }
});

test("HubIntentPayload accepts optional agent_cli and provider from Hub composition", () => {
  const cred = "11111111-1111-4111-8111-111111111111";
  const ok = HubDecisionPayload.safeParse({
    intents: [
      {
        from: [rootId],
        role: "explore",
        description: "12345678",
        prompt: "p".repeat(40),
        agent_cli: "dsh",
        provider: "anthropic",
        runtime_image_key: "deepsonar-chrome-fuzz",
      },
    ],
  });
  assert.equal(ok.success, true);
  assert.equal(ok.success && ok.data.intents?.[0]?.agent_cli, "dsh");
  assert.equal(ok.success && ok.data.intents?.[0]?.provider, "anthropic");

  for (const bad of ["codex", "claude", "", "DSH"]) {
    const parsed = HubDecisionPayload.safeParse({
      intents: [
        {
          from: [rootId],
          role: "explore",
          description: "12345678",
          prompt: "p".repeat(40),
          agent_cli: bad,
        },
      ],
    });
    assert.equal(parsed.success, false, `must reject agent_cli=${bad}`);
  }

  const badCred = HubDecisionPayload.safeParse({
    intents: [
      {
        from: [rootId],
        role: "explore",
        description: "12345678",
        prompt: "p".repeat(40),
        provider: "",
      },
    ],
  });
  assert.equal(badCred.success, false);
});

test("HubIntentPayload accepts governed model proposals and capability requirements", () => {
  const parsed = HubDecisionPayload.safeParse({
    intents: [{
      from: [rootId],
      role: "explore",
      description: "选择满足能力的模型",
      prompt: "p".repeat(40),
      model_ref: "claude-sonnet-4-5",
      model_requirements: {
        min_context_window: 100_000,
        require_tools: true,
        reasoning_effort: "high",
      },
    }],
  });
  assert.equal(parsed.success, true);
  assert.equal(parsed.success && parsed.data.intents?.[0]?.model_ref, "claude-sonnet-4-5");
});
