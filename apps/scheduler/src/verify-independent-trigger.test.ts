import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { normalizeTaskContract, type TaskContract } from "@deepsonar/shared-types";
import type { sql } from "./db.js";
import {
  classifyCreatorJobVerifyTriggerPolicy,
  classifyHardDependencyPauseReason,
  triggerIndependentVerificationAfterCreatorExit,
} from "./verify-independent-trigger.js";

type Tx = typeof sql;

const SAMPLE_CONTRACT: TaskContract = normalizeTaskContract({
  schema_version: 1,
  template_id: "engineering",
  template_version: 1,
  objective: "Inspect target module",
  targets: ["example.test"],
  scope: ["example.test"],
  acceptance: ["Report verified evidence"],
  evidence: ["command output"],
  stop_conditions: ["Stop at scope boundary"],
  required_actions: ["read"],
  allowed_actions: ["read"],
});

function createFakeTx(opts: {
  canvas?: { status: string; target_json: Record<string, unknown> } | null;
  findings?: Array<Record<string, unknown>>;
  failOnFindingId?: string;
}) {
  const calls: string[] = [];
  let savepointDepth = 0;
  let savepointCount = 0;
  const tx = (async (strings: TemplateStringsArray, ..._values: unknown[]) => {
    const query = strings.join("?").replace(/\s+/g, " ").trim();
    calls.push(query);
    if (query.includes("FROM canvases")) {
      return opts.canvas ? [opts.canvas] : [];
    }
    if (query.includes("FROM findings f")) {
      return opts.findings ?? [];
    }
    return [];
  }) as unknown as Tx & { savepoint: <T>(cb: (nested: Tx) => Promise<T>) => Promise<T> };
  tx.savepoint = async <T>(cb: (nested: Tx) => Promise<T>): Promise<T> => {
    savepointDepth += 1;
    savepointCount += 1;
    try {
      return await cb(tx);
    } finally {
      savepointDepth -= 1;
    }
  };
  return { tx, calls, getSavepointDepth: () => savepointDepth, getSavepointCount: () => savepointCount };
}

test("三分法策略：仅允许活跃且未暂停画布上非系统创建任务异常退出自动派发验证", () => {
  for (const terminalStatus of ["failed", "timeout", "orphan"] as const) {
    assert.deepEqual(
      classifyCreatorJobVerifyTriggerPolicy({
        jobType: "audit",
        terminalStatus,
        canvasStatus: "active",
        canvasTargetJson: {},
      }),
      { allowAutoDispatch: true, reason: "creator_abnormal_exit" },
    );
  }

  // 用户主动取消：严禁自动派生新验证任务
  assert.deepEqual(
    classifyCreatorJobVerifyTriggerPolicy({
      jobType: "audit",
      terminalStatus: "cancelled",
      canvasStatus: "active",
      canvasTargetJson: {},
    }),
    { allowAutoDispatch: false, reason: "creator_job_cancelled" },
  );

  // 平台主动停止：严禁自动派生
  assert.deepEqual(
    classifyCreatorJobVerifyTriggerPolicy({
      jobType: "audit",
      terminalStatus: "failed",
      isPlatformStop: true,
      canvasStatus: "active",
      canvasTargetJson: {},
    }),
    { allowAutoDispatch: false, reason: "platform_stop" },
  );

  // 正常成功退出不走异常退出补偿触发器
  assert.deepEqual(
    classifyCreatorJobVerifyTriggerPolicy({
      jobType: "audit",
      terminalStatus: "succeeded",
      canvasStatus: "active",
      canvasTargetJson: {},
    }),
    { allowAutoDispatch: false, reason: "not_abnormal_exit" },
  );

  // 系统任务类型不触发
  for (const jobType of ["verify_finding", "report", "hub_reason", "goal_dispatcher", "platform_status_summary"]) {
    assert.deepEqual(
      classifyCreatorJobVerifyTriggerPolicy({
        jobType,
        terminalStatus: "failed",
        canvasStatus: "active",
        canvasTargetJson: {},
      }),
      { allowAutoDispatch: false, reason: "non_creator_job_type" },
    );
  }

  // 画布非活跃/暂停/自动停止/Hub 暂停：均严禁派发
  assert.equal(
    classifyCreatorJobVerifyTriggerPolicy({
      jobType: "audit",
      terminalStatus: "failed",
      canvasStatus: "archived",
      canvasTargetJson: {},
    }).reason,
    "canvas_inactive",
  );
  assert.equal(
    classifyCreatorJobVerifyTriggerPolicy({
      jobType: "audit",
      terminalStatus: "failed",
      canvasStatus: "active",
      canvasTargetJson: { execution_control: { paused: true } },
    }).reason,
    "canvas_paused",
  );
  assert.equal(
    classifyCreatorJobVerifyTriggerPolicy({
      jobType: "audit",
      terminalStatus: "failed",
      canvasStatus: "active",
      canvasTargetJson: { convergence: { auto_stopped: true } },
    }).reason,
    "canvas_auto_stopped",
  );
  assert.equal(
    classifyCreatorJobVerifyTriggerPolicy({
      jobType: "audit",
      terminalStatus: "failed",
      canvasStatus: "active",
      canvasTargetJson: { convergence: { hub_paused: true } },
    }).reason,
    "canvas_hub_paused",
  );
});

test("异常退出且画布活跃授权有效时：自动派发独立验证轮并隔离单条创建失败", async () => {
  const { tx, getSavepointDepth, getSavepointCount } = createFakeTx({
    canvas: { status: "active", target_json: {} },
    findings: [
      { id: "finding-1", severity: "high", verify_status: "pending" },
      { id: "finding-2", severity: "critical", verify_status: "pending" },
    ],
  });
  const createdIds: Array<{ findingId: string; manualOverride: boolean | undefined; reason: string | undefined }> = [];
  const res = await triggerIndependentVerificationAfterCreatorExit(
    tx,
    {
      job: {
        id: "job-creator-1",
        project_id: "proj-1",
        canvas_id: "canvas-1",
        type: "audit",
        priority: 20,
        followup_depth: 1,
        agent_snapshot_json: { task_contract: SAMPLE_CONTRACT, allow_egress: true },
      },
      terminalStatus: "failed",
    },
    {
      rulesForProject: (async () => ({ allowEgress: true })) as never,
      taskContractPreflight: (async () => []) as never,
      createVerifyRound: (async (_scoped: unknown, opts: { finding: Record<string, unknown>; manualOverride?: boolean; reason?: string }) => {
        createdIds.push({
          findingId: String(opts.finding.id),
          manualOverride: opts.manualOverride,
          reason: opts.reason,
        });
        if (opts.finding.id === "finding-1") {
          throw new Error("simulated transient round creation failure");
        }
        return { jobId: "verify-job-2", roundId: "round-2", attempt: 1 };
      }) as never,
    },
  );
  assert.equal(res.auth_stopped, false);
  assert.equal(res.blocked_reason, null);
  assert.deepEqual(createdIds, [
    { findingId: "finding-1", manualOverride: false, reason: "creator_abnormal_exit" },
    { findingId: "finding-2", manualOverride: false, reason: "creator_abnormal_exit" },
  ]);
  assert.equal(getSavepointCount(), 2);
  assert.equal(getSavepointDepth(), 0);
  assert.deepEqual(res.triggered, [
    { findingId: "finding-2", verifyJobId: "verify-job-2", roundId: "round-2", attempt: 1 },
  ]);
});

test("用户主动取消创建任务时：直接阻断且不查询画布或派生验证", async () => {
  const { tx, calls } = createFakeTx({
    canvas: { status: "active", target_json: {} },
    findings: [{ id: "finding-1", severity: "high", verify_status: "pending" }],
  });
  let createCalls = 0;
  const res = await triggerIndependentVerificationAfterCreatorExit(
    tx,
    {
      job: {
        id: "job-cancelled-1",
        project_id: "proj-1",
        canvas_id: "canvas-1",
        type: "audit",
      },
      terminalStatus: "cancelled",
    },
    {
      createVerifyRound: (async () => {
        createCalls += 1;
        return null;
      }) as never,
    },
  );
  assert.equal(res.blocked_reason, "creator_job_cancelled");
  assert.equal(res.auth_stopped, false);
  assert.deepEqual(res.triggered, []);
  assert.equal(createCalls, 0);
  assert.equal(calls.length, 0);
});

test("硬依赖失效（目标授权撤销/漂移）时：置 Canvas auto_stopped+paused_reason 且零验证派发", async () => {
  const { tx, getSavepointDepth, getSavepointCount } = createFakeTx({
    canvas: { status: "active", target_json: {} },
    findings: [{ id: "finding-1", severity: "high", verify_status: "pending" }],
  });
  let convergencePatch: Record<string, unknown> | null = null;
  let createCalls = 0;
  const fixedNow = new Date("2026-12-26T05:00:00.000Z");
  const res = await triggerIndependentVerificationAfterCreatorExit(
    tx,
    {
      job: {
        id: "job-auth-revoked-1",
        project_id: "proj-1",
        canvas_id: "canvas-1",
        type: "audit",
        agent_snapshot_json: {
          task_contract: SAMPLE_CONTRACT,
          allow_egress: true,
          target_authorization: { principal_id: "actor-1", grant_id: "grant-revoked" },
        },
      },
      terminalStatus: "timeout",
    },
    {
      rulesForProject: (async () => ({ allowEgress: true })) as never,
      taskContractPreflight: (async () => [
        {
          code: "target_authorization_grant_invalid",
          path: "task_contract.identity",
          message: "grant revoked",
          suggestion: "re-authorize",
        },
      ]) as never,
      patchCanvasConvergence: (async (_db: unknown, _canvasId: string, patch: Record<string, unknown>) => {
        convergencePatch = patch;
        return patch;
      }) as never,
      createVerifyRound: (async () => {
        createCalls += 1;
        return null;
      }) as never,
      now: () => fixedNow,
    },
  );
  assert.equal(res.auth_stopped, true);
  assert.equal(res.blocked_reason, "target_authorization_grant_invalid");
  assert.deepEqual(res.triggered, []);
  assert.equal(createCalls, 0);
  assert.deepEqual(convergencePatch, {
    hub_paused: true,
    auto_stopped: true,
    paused_reason: "target_authorization_grant_invalid",
    paused_at: "2026-12-26T05:00:00.000Z",
  });
});

test("冻结 task_contract 损坏时：fail closed 置 Canvas 停止且零验证派发", async () => {
  const { tx } = createFakeTx({
    canvas: { status: "active", target_json: {} },
    findings: [{ id: "finding-1", severity: "high", verify_status: "pending" }],
  });
  let convergencePatch: Record<string, unknown> | null = null;
  let createCalls = 0;
  const fixedNow = new Date("2026-12-26T05:30:00.000Z");
  const res = await triggerIndependentVerificationAfterCreatorExit(
    tx,
    {
      job: {
        id: "job-invalid-contract-1",
        project_id: "proj-1",
        canvas_id: "canvas-1",
        type: "audit",
        agent_snapshot_json: { task_contract: { schema_version: 999 } },
      },
      terminalStatus: "orphan",
    },
    {
      patchCanvasConvergence: (async (_db: unknown, _canvasId: string, patch: Record<string, unknown>) => {
        convergencePatch = patch;
        return patch;
      }) as never,
      createVerifyRound: (async () => {
        createCalls += 1;
        return null;
      }) as never,
      now: () => fixedNow,
    },
  );
  assert.equal(res.auth_stopped, true);
  assert.equal(res.blocked_reason, "hard_dependency_blocked:task_contract_invalid");
  assert.deepEqual(res.triggered, []);
  assert.equal(createCalls, 0);
  assert.deepEqual(convergencePatch, {
    hub_paused: true,
    auto_stopped: true,
    paused_reason: "hard_dependency_blocked:task_contract_invalid",
    paused_at: "2026-12-26T05:30:00.000Z",
  });
});

test("异常退出且无 pending Finding 时：不发外部授权预检且不改写 Canvas convergence", async () => {
  const { tx } = createFakeTx({
    canvas: { status: "active", target_json: {} },
    findings: [],
  });
  let preflightCalls = 0;
  let patchCalls = 0;
  let createCalls = 0;
  const res = await triggerIndependentVerificationAfterCreatorExit(
    tx,
    {
      job: {
        id: "job-no-findings-1",
        project_id: "proj-1",
        canvas_id: "canvas-1",
        type: "audit",
        agent_snapshot_json: {
          task_contract: SAMPLE_CONTRACT,
          allow_egress: true,
          target_authorization: { principal_id: "actor-1", grant_id: "grant-revoked" },
        },
      },
      terminalStatus: "failed",
    },
    {
      rulesForProject: (async () => ({ allowEgress: true })) as never,
      taskContractPreflight: (async () => {
        preflightCalls += 1;
        return [
          {
            code: "target_authorization_grant_invalid",
            path: "task_contract.identity",
            message: "grant revoked",
            suggestion: "re-authorize",
          },
        ];
      }) as never,
      patchCanvasConvergence: (async () => {
        patchCalls += 1;
        return {};
      }) as never,
      createVerifyRound: (async () => {
        createCalls += 1;
        return null;
      }) as never,
    },
  );
  assert.equal(res.auth_stopped, false);
  assert.equal(res.blocked_reason, null);
  assert.deepEqual(res.triggered, []);
  assert.equal(preflightCalls, 0);
  assert.equal(patchCalls, 0);
  assert.equal(createCalls, 0);
});

test("硬依赖非授权阻塞原因归一化与终态接线回归", () => {
  assert.equal(
    classifyHardDependencyPauseReason([
      { code: "target_authorization_revoked", path: "task_contract", message: "revoked", suggestion: "stop" },
    ]),
    "target_authorization_grant_invalid",
  );
  assert.equal(
    classifyHardDependencyPauseReason([
      { code: "task_contract_egress_denied", path: "allowed_actions", message: "denied", suggestion: "stop" },
    ]),
    "hard_dependency_blocked:task_contract_egress_denied",
  );

  for (const rel of ["core.ts", "reaper.ts", "dispatcher.ts"]) {
    const src = readFileSync(new URL(`./${rel}`, import.meta.url), "utf8");
    assert.ok(src.includes("triggerIndependentVerificationAfterCreatorExit"), `${rel} must invoke triggerIndependentVerificationAfterCreatorExit`);
    assert.ok(src.includes("if (!authStopped)"), `${rel} must skip idleWake advanceCanvasAfterTerminalJob when authStopped`);
  }
});
