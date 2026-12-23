import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  beginEffect,
  markAttemptInterrupted,
  requestAttemptCancel,
  settleAttemptTerminal,
  settleEffect,
  settleUnstartedAgentRunEffect,
  settleUnstartedProvisionEffect,
  updateAttemptResource,
  updateAttemptSession,
  type AttemptDatabase,
} from "./application.js";
import { ControlInputError } from "../../control-input.js";
import { buildAttemptState, compactAttemptOutcome, type AttemptState, type AttemptStatus } from "./model.js";

type FakeEffect = {
  effect_id: string;
  effect_kind: string;
  status: "effect_pending" | "settled" | "unknown";
};

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/**
 * 只模拟 Attempt application seam 实际使用的 SQL 形状。
 * 每个调用都是同步线性化的，测试通过显式交错调用验证迟到结果不能复活终态。
 */
function fakeAttemptDatabase(initialState: AttemptState): {
  db: AttemptDatabase;
  evidence: { usageRows: number; canvasNodeId: string | null; canvasReceiptPresent: boolean; canvasDeliveryDelivered: boolean | null };
  read: () => { status: AttemptStatus; state: AttemptState; effect: FakeEffect | null };
} {
  let state = clone(initialState);
  let status: AttemptStatus = "active";
  let effect: FakeEffect | null = null;
  const evidence = { usageRows: 0, canvasNodeId: null as string | null, canvasReceiptPresent: true, canvasDeliveryDelivered: null };
  const row = () => ({
    id: state.attempt_id,
    job_id: state.job_id,
    status,
    phase: state.phase,
    state_json: clone(state),
    sandbox_id: state.sandbox_id,
    session_id: state.session_id,
    attempt_no: state.attempt_no,
    snapshot_identity_json: clone(state.snapshot_identity),
    outcome_json: clone(state.outcome),
  });
  const db = Object.assign(
    ((strings: TemplateStringsArray | Record<string, unknown>, ...values: unknown[]) => {
      // postgres.js 也会把对象传给 db({...}) 生成 INSERT 片段。
      if (!Array.isArray(strings)) return strings;
      const query = strings.join(" ").replace(/\s+/gu, " ").trim();
      // #874: the interrupt path settles by effect row id, not by (attempt, effect_id).
      if (query.includes("UPDATE job_attempt_effects SET status = 'settled'") && query.includes("WHERE id =")) {
        if (effect?.status === "effect_pending") effect.status = "settled";
        return [];
      }
      if (query.includes("UPDATE job_attempt_effects SET status = 'unknown'") && query.includes("WHERE id =")) {
        if (effect?.status === "effect_pending") effect.status = "unknown";
        return [];
      }
      if (query.includes("SELECT * FROM job_attempts WHERE id")) return status === "active" ? [row()] : [];
      if (query.includes("SELECT * FROM job_attempts WHERE job_id")) return status === "active" ? [row()] : [];
      if (query.includes("SELECT job_id FROM job_attempts")) return [{ job_id: state.job_id }];

      if (query.includes("INSERT INTO job_attempt_effects")) {
        const input = values.find((value): value is Record<string, unknown> => (
          Boolean(value) && typeof value === "object" && "effect_id" in (value as Record<string, unknown>)
        ));
        if (effect) return [];
        effect = {
          effect_id: String(input?.effect_id ?? "unknown"),
          effect_kind: String(input?.effect_kind ?? "unknown"),
          status: "effect_pending",
        };
        return [{ id: "effect-row" }];
      }
      if (query.includes("SELECT status FROM job_attempt_effects")) {
        return effect ? [{ status: effect.status }] : [];
      }
      if (query.includes("status = CASE") && query.includes("effect_kind = 'agent_run'")) {
        if (effect?.status === "effect_pending") {
          const terminalStatus = values.find((value): value is AttemptStatus => (
            value === "succeeded" || value === "failed" || value === "cancelled" || value === "timeout" || value === "orphan"
          ));
          effect.status = terminalStatus === "succeeded" && effect.effect_kind === "agent_run"
            ? "settled"
            : "unknown";
        }
        return [];
      }
      if (query.includes("UPDATE job_attempt_effects SET")) {
        if (!effect || effect.status !== "effect_pending") return [];
        const nextStatus = values.find((value): value is "settled" | "unknown" => value === "settled" || value === "unknown");
        effect.status = nextStatus ?? "unknown";
        return [{ effect_kind: effect.effect_kind }];
      }
      if (query.includes("UPDATE job_attempts SET")) {
        const nextState = values.find((value): value is AttemptState => (
          Boolean(value) && typeof value === "object" && (value as Record<string, unknown>).version === 1
            && (value as Record<string, unknown>).attempt_id === state.attempt_id
        ));
        if (nextState) state = clone(nextState);
        if (query.includes("phase = 'terminal'")) {
          const nextStatus = values.find((value): value is AttemptStatus => (
            value === "succeeded" || value === "failed" || value === "cancelled" || value === "timeout" || value === "orphan"
          ));
          if (nextStatus) status = nextStatus;
        } else if (query.includes("status = 'interrupted'")) {
          status = "interrupted";
        }
        return status === "active" || nextState ? [row()] : [];
      }
      throw new Error(`unexpected fake Attempt query: ${query}`);
    }) as unknown as AttemptDatabase,
    {
      json: (value: unknown) => value,
      // #874: evidence for the in-flight effects of the interrupted attempt.
      unsafe: (text: string) => {
        if (!text.includes("FROM job_attempt_effects e")) throw new Error(`unexpected fake unsafe query: ${text.slice(0, 80)}`);
        if (!effect || effect.status !== "effect_pending") return [];
        return [{
          id: "effect-row",
          effect_kind: effect.effect_kind,
          attempt_status: status,
          sandbox_id: state.sandbox_id ?? null,
          usage_rows: evidence.usageRows,
          canvas_node_id: evidence.canvasNodeId,
          canvas_receipt_present: evidence.canvasReceiptPresent,
          canvas_delivery_delivered: evidence.canvasDeliveryDelivered,
        }];
      },
    },
  );
  return {
    db,
    evidence,
    read: () => ({ status, state: clone(state), effect: effect ? clone(effect) : null }),
  };
}

function attemptState(): AttemptState {
  return buildAttemptState({
    attemptId: "attempt-race-1",
    jobId: "job-race-1",
    attemptNo: 1,
    snapshotIdentity: {
      snapshot_sha256: "a".repeat(64),
      agent_cli: "claude-code",
      adapter_id: "claude-code",
      adapter_version: "1.0.0",
      runtime_image_ref: "deepsonar-base@sha256:abc",
      runtime_image_key: "deepsonar-base",
    },
  });
}

test("省略 sessionId 时不写入 undefined 且保留原值", async () => {
  const state = {
    version: 1 as const,
    attempt_id: "attempt-1",
    job_id: "job-1",
    attempt_no: 1,
    phase: "preparing" as const,
    replay_policy: "never" as const,
    cancel_requested: false,
    current_effect_id: null,
    sandbox_id: "sandbox-old",
    session_id: "session-original",
    session_file: null,
    resource_labels: { "deepsonar.job": "job-1" },
    snapshot_identity: { agent_cli: "claude-code" },
    outcome: {},
  };
  let updateValues: unknown[] = [];
  const db = Object.assign(
    ((strings: TemplateStringsArray, ...values: unknown[]) => {
      const query = strings.join(" ");
      if (query.includes("UPDATE job_attempts SET")) updateValues = values;
      if (query.includes("SELECT * FROM job_attempts")) {
        return Promise.resolve([{ id: "attempt-1", job_id: "job-1", state_json: state }]);
      }
      if (query.includes("UPDATE job_attempts SET")) {
        return Promise.resolve([{ id: "attempt-1", job_id: "job-1", state_json: state }]);
      }
      throw new Error(`unexpected query: ${query}`);
    }) as unknown as AttemptDatabase,
    { json: (value: unknown) => value },
  );

  await updateAttemptResource(db, "attempt-1", { sandboxId: "sandbox-new", phase: "provisioned" });

  assert.ok(updateValues.length > 0);
  assert.ok(updateValues.every((value) => value !== undefined), "postgres.js 参数不得包含 undefined");
  const nextState = updateValues.find((value) => (
    value !== null && typeof value === "object" && !Array.isArray(value)
      && "session_id" in (value as Record<string, unknown>)
  )) as Record<string, unknown> | undefined;
  assert.equal(nextState?.session_id, "session-original");
});

test("结构化会话身份持久化到 Attempt total state 并拒绝越界路径", async () => {
  const { db, read } = fakeAttemptDatabase(attemptState());
  await updateAttemptSession(db, "attempt-race-1", {
    sessionId: "session-1",
    sessionFile: "/workspace/.deepsonar-home/.pi/agent/session.jsonl",
  });
  assert.equal(read().state.session_id, "session-1");
  assert.equal(read().state.session_file, "/workspace/.deepsonar-home/.pi/agent/session.jsonl");
  await assert.rejects(
    updateAttemptSession(db, "attempt-race-1", { sessionId: "session-2" }),
    /禁止切换会话/,
  );
  await assert.rejects(
    updateAttemptSession(db, "attempt-race-1", { sessionId: "session-1", sessionFile: "/workspace/other.jsonl" }),
    /禁止切换会话文件/,
  );
  await assert.rejects(
    updateAttemptSession(db, "attempt-race-1", { sessionId: "session-1", sessionFile: "/tmp/session.jsonl" }),
    /workspace/,
  );
  await assert.rejects(
    updateAttemptSession(db, "attempt-race-1", { sessionId: "session-1", sessionFile: "/workspace/../tmp/session.jsonl" }),
    /workspace/,
  );
});

test("取消先线性化时，禁止新效果且迟到 settlement 不能复活 Attempt", async () => {
  const { db, read } = fakeAttemptDatabase(attemptState());
  await beginEffect(db, "attempt-race-1", {
    effectId: "agent_run:1",
    kind: "agent_run",
    intent: { runner: "fake" },
  });
  await requestAttemptCancel(db, "job-race-1", "用户取消");
  await assert.rejects(
    beginEffect(db, "attempt-race-1", {
      effectId: "agent_resume:1",
      kind: "agent_resume",
      intent: { reason: "late retry" },
    }),
    /取消.*禁止启动/,
  );
  await settleAttemptTerminal(db, "job-race-1", "cancelled", { reason: "用户取消" }, "用户取消");
  const beforeLateSettlement = read();
  await settleEffect(db, "attempt-race-1", "agent_run:1", { status: "settled", outcome: { exit: 0 } });
  assert.deepEqual(read(), beforeLateSettlement);
  assert.equal(read().status, "cancelled");
  assert.equal(read().effect?.status, "unknown");
});

test("重启中断在途 effect 时结清已可判定的项，不重放、不新起执行", async () => {
  const { db, read } = fakeAttemptDatabase(attemptState());
  await beginEffect(db, "attempt-race-1", {
    effectId: "provision:1",
    kind: "provision",
    resourceIdentity: { job_id: "job-race-1", attempt_id: "attempt-race-1" },
    intent: { image: "deepsonar-base@sha256:abc" },
  });
  await markAttemptInterrupted(db, "job-race-1", "scheduler restart");
  const afterRestart = read();
  assert.equal(afterRestart.status, "interrupted");
  assert.equal(afterRestart.state.phase, "interrupted");
  // A missing sandbox id is NOT proof the create never happened: the dispatcher
  // commits the provision intent before calling the runner, so the interrupt path
  // keeps `provision` unknown instead of inventing `not_applied` (#874 review).
  assert.equal(afterRestart.effect?.status, "unknown");
  // Settled effects stay immutable: a late report cannot resurrect or replay them.
  await settleEffect(db, "attempt-race-1", "provision:1", { status: "settled", outcome: { sandbox_id: "late" } });
  assert.deepEqual(read(), afterRestart);
});

test("中断路径保留真正无法判定的 effect 为 unknown（gateway 无 usage 行）", async () => {
  const { db, evidence, read } = fakeAttemptDatabase(attemptState());
  evidence.usageRows = 0;
  await beginEffect(db, "attempt-race-1", {
    effectId: "gateway:1",
    kind: "gateway_model_request",
    intent: { path: "/v1/messages" },
  });
  await markAttemptInterrupted(db, "job-race-1", "scheduler restart");
  assert.equal(read().effect?.status, "unknown", "no usage row means the upstream effect cannot be proven");
});

test("中断路径按 usage 证据结清 gateway 请求（有 ledger 行）", async () => {
  const { db, evidence, read } = fakeAttemptDatabase(attemptState());
  evidence.usageRows = 2;
  await beginEffect(db, "attempt-race-1", {
    effectId: "gateway:2",
    kind: "gateway_model_request",
    intent: { path: "/v1/messages" },
  });
  await markAttemptInterrupted(db, "job-race-1", "scheduler restart");
  assert.equal(read().effect?.status, "settled", "recorded usage proves the request was applied");
});

test("中断路径不把数据库状态当作 runner 已退出的证据", async () => {
  const { db, read } = fakeAttemptDatabase(attemptState());
  await beginEffect(db, "attempt-race-1", {
    effectId: "agent_run:1",
    kind: "agent_run",
    intent: { runner: "fake" },
  });
  await markAttemptInterrupted(db, "job-race-1", "scheduler restart");
  // `markAttemptInterrupted` runs inside a transaction; the caller destroys the
  // sandbox afterwards and a failed destroy is only logged. Settling here would
  // claim an exit nobody observed.
  assert.equal(read().effect?.status, "unknown");
});

test("中断路径结清已有正面证据的 canvas 投递", async () => {
  const { db, evidence, read } = fakeAttemptDatabase(attemptState());
  evidence.canvasNodeId = "node-1";
  evidence.canvasDeliveryDelivered = true;
  await beginEffect(db, "attempt-race-1", {
    effectId: "canvas:1",
    kind: "canvas_delivery",
    intent: { node: "node-1" },
  });
  await markAttemptInterrupted(db, "job-race-1", "scheduler restart");
  assert.equal(read().effect?.status, "settled", "an existing canvas node proves the write happened");
});

test("settleAttemptTerminal 把合法长 CJK summary 收成 hash+bytes，不杀 Attempt", async () => {
  const { db, read } = fakeAttemptDatabase(attemptState());
  const summary = `${"界".repeat(2730)}ab`;
  assert.equal(Buffer.byteLength(summary, "utf8"), 8192);
  await settleAttemptTerminal(db, "job-race-1", "succeeded", { job_status: "succeeded", summary });
  const terminal = read();
  assert.equal(terminal.status, "succeeded");
  assert.deepEqual(terminal.state.outcome, {
    ...compactAttemptOutcome({ job_status: "succeeded", summary }),
  });
  assert.equal(typeof terminal.state.outcome.summary, "undefined");
  assert.equal(terminal.state.outcome.summary_bytes, 8192);
});

test("settleAttemptTerminal 超限 outcome 抛 ControlInputError 而不是裸 Error", async () => {
  const { db, read } = fakeAttemptDatabase(attemptState());
  await assert.rejects(
    settleAttemptTerminal(db, "job-race-1", "succeeded", { extra: "x".repeat(9000) }),
    (error: unknown) => error instanceof ControlInputError && error.code === "invalid_done" && error.retryable,
  );
  assert.equal(read().status, "active");
});

test("provision 失败且缺少 sandbox_id 时，终态仍保留 unknown",  async () => {
  const { db, read } = fakeAttemptDatabase(attemptState());
  await beginEffect(db, "attempt-race-1", {
    effectId: "provision:1",
    kind: "provision",
    resourceIdentity: { job_id: "job-race-1" },
    intent: { image: "deepsonar-base@sha256:abc" },
  });
  await settleAttemptTerminal(db, "job-race-1", "failed", { reason: "sandbox_start_failed" }, "DOCKER::SANDBOX_START_FAILED");
  assert.equal(read().status, "failed");
  assert.equal(read().effect?.status, "unknown");
});

test("provision 已绑定 sandbox_id 后失败，终态仍把未收口效果标 unknown", async () => {
  const { db, read } = fakeAttemptDatabase(attemptState());
  await updateAttemptResource(db, "attempt-race-1", { sandboxId: "sandbox-live", phase: "provisioned" });
  await beginEffect(db, "attempt-race-1", {
    effectId: "provision:1",
    kind: "provision",
    resourceIdentity: { job_id: "job-race-1", sandbox_id: "sandbox-live" },
    intent: { image: "deepsonar-base@sha256:abc" },
  });
  await settleAttemptTerminal(db, "job-race-1", "failed", { reason: "exception" }, "running destroy raced");
  assert.equal(read().status, "failed");
  assert.equal(read().state.sandbox_id, "sandbox-live");
  assert.equal(read().effect?.status, "unknown");
});

test("timeout / cancelled / orphan 的未收口 provision 仍是 unknown", async () => {
  for (const status of ["timeout", "cancelled", "orphan"] as const) {
    const { db, read } = fakeAttemptDatabase({
      ...attemptState(),
      attempt_id: `attempt-${status}`,
      job_id: `job-${status}`,
    });
    await beginEffect(db, `attempt-${status}`, {
      effectId: "provision:1",
      kind: "provision",
      resourceIdentity: { job_id: `job-${status}` },
      intent: { image: "deepsonar-base@sha256:abc" },
    });
    await settleAttemptTerminal(db, `job-${status}`, status, { reason: status }, status);
    assert.equal(read().status, status, status);
    assert.equal(read().effect?.status, "unknown", status);
  }
});

test("settleAttemptTerminal 没有缺资源身份的 never_started 推断", async () => {
  const source = readFileSync(new URL("./application.ts", import.meta.url), "utf8");
  const terminal = source.slice(source.indexOf("export async function settleAttemptTerminal"));
  assert.doesNotMatch(terminal, /settleFailedUnstartedProvision|neverStartedOutcome/);
  assert.doesNotMatch(terminal.slice(0, terminal.indexOf("export async function markAttemptInterrupted")), /\$\{sandboxId\} IS NULL/);
});

test("settleUnstartedProvisionEffect 仅记录显式宿主 no-start 证明，终态保留该 settlement",  async () => {
  const { db, read } = fakeAttemptDatabase(attemptState());
  await beginEffect(db, "attempt-race-1", {
    effectId: "provision:1",
    kind: "provision",
    resourceIdentity: { job_id: "job-race-1" },
    intent: { image: "deepsonar-base@sha256:abc" },
  });
  await settleUnstartedProvisionEffect(db, "attempt-race-1", "provision:1", "HOST_PROVISION_NOT_CALLED");
  const after = read();
  assert.equal(after.effect?.status, "settled");
  assert.equal(after.status, "active");
  assert.notEqual(after.state.phase, "provisioned");
  assert.equal(after.state.phase, "settling");
  await settleAttemptTerminal(db, "job-race-1", "failed", { reason: "host_pre_call_rejected" });
  assert.equal(read().effect?.status, "settled", "terminal settlement preserves already explicit host proof");
});

test("settleUnstartedAgentRunEffect 在未启动外部进程前结清 agent_run，终态保留 settled；未显式证明时仍标 unknown", async () => {
  const preLaunch = fakeAttemptDatabase(attemptState());
  await beginEffect(preLaunch.db, "attempt-race-1", {
    effectId: "agent_run:1",
    kind: "agent_run",
    intent: { runner: "real", job_type: "goal_dispatcher" },
  });
  await settleUnstartedAgentRunEffect(preLaunch.db, "attempt-race-1", "agent_run:1", "FROZEN_FINDING_PROTOCOL_MISSING");
  assert.equal(preLaunch.read().effect?.status, "settled");
  assert.equal(preLaunch.read().state.phase, "settling");
  await settleAttemptTerminal(preLaunch.db, "job-race-1", "failed", { reason: "exception" }, "FROZEN_FINDING_PROTOCOL_MISSING");
  assert.equal(preLaunch.read().status, "failed");
  assert.equal(preLaunch.read().effect?.status, "settled", "显式 pre-launch no-start 证明必须在终态保留 settled");

  // 反例：已进入外部执行（未调用 settleUnstartedAgentRunEffect）时，失败必须 fail-closed 为 unknown
  const started = fakeAttemptDatabase(attemptState());
  await beginEffect(started.db, "attempt-race-1", {
    effectId: "agent_run:1",
    kind: "agent_run",
    intent: { runner: "real", job_type: "goal_dispatcher" },
  });
  await settleAttemptTerminal(started.db, "job-race-1", "failed", { reason: "exception" }, "SANDBOX_STREAM_ABORTED");
  assert.equal(started.read().status, "failed");
  assert.equal(started.read().effect?.status, "unknown", "无显式 no-start 证明时 agent_run 失败必须保持 unknown");
});

test("terminal 收口后，迟到的 Agent effect settlement 是幂等 no-op", async () => {
  const { db, read } = fakeAttemptDatabase(attemptState());
  await beginEffect(db, "attempt-race-1", {
    effectId: "agent_run:1",
    kind: "agent_run",
    intent: { runner: "fake" },
  });
  assert.equal(read().effect?.effect_kind, "agent_run");
  await settleAttemptTerminal(db, "job-race-1", "succeeded", { summary: "done" });
  const terminal = read();
  assert.equal(terminal.status, "succeeded");
  assert.equal(terminal.effect?.status, "settled");
  await settleEffect(db, "attempt-race-1", "agent_run:1", { status: "unknown", error: "late process error" });
  assert.deepEqual(read(), terminal);
});
