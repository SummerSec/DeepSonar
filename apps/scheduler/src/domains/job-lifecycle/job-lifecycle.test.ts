import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import type { sql } from "../../db.js";
import {
  createJobLifecycleApplication,
  createSqlJobLifecycleApplication,
  type JobTransitionRequest,
} from "./application.js";
import { completionReceiptId } from "../event-ingestion/completion-receipt.js";
import { registerProvisionCancellation } from "../job-attempt/index.js";
import {
  JOB_STATUSES,
  JOB_TRANSITIONS,
  TERMINAL_JOB_STATUSES,
  allowedSourcesForTarget,
  canTransition,
  isKnownJobStatus,
  isTerminalJobStatus,
} from "./transition-policy.js";

const architectureDoc = readFileSync(
  new URL("../../../../../docs/ARCHITECTURE_SCHEDULER_BOUNDED_CONTEXTS.md", import.meta.url),
  "utf8",
);

const expectedTransitions: Record<string, readonly string[]> = {
  pending: ["claimed", "cancelled"],
  claimed: ["provisioning", "cancelled", "failed"],
  provisioning: ["running", "failed", "cancelled"],
  running: ["succeeded", "failed", "timeout", "orphan", "cancelled", "waiting_human"],
  waiting_human: ["pending", "cancelled", "failed"],
  failed: ["pending"],
  timeout: ["pending"],
  orphan: ["pending"],
  succeeded: [],
  cancelled: [],
};

test("Job lifecycle policy exposes the complete legal/illegal transition matrix", () => {
  assert.deepEqual(JOB_STATUSES, Object.keys(expectedTransitions));
  assert.deepEqual(JOB_TRANSITIONS, expectedTransitions);

  const matrixStatuses: readonly string[] = [...JOB_STATUSES, "unknown"];
  for (const from of matrixStatuses) {
    for (const to of matrixStatuses) {
      const expected = expectedTransitions[from]?.includes(to) ?? false;
      assert.equal(canTransition(from, to), expected, `${from} -> ${to}`);
    }
  }

  assert.equal(canTransition("pending", "PENDING"), false);
  assert.equal(isKnownJobStatus("running"), true);
  assert.equal(isKnownJobStatus("future_status"), false);
});

test("target source guards are deterministic and reject unknown targets", () => {
  assert.deepEqual(allowedSourcesForTarget("pending"), ["waiting_human", "failed", "timeout", "orphan"]);
  assert.deepEqual(allowedSourcesForTarget("cancelled"), ["pending", "claimed", "provisioning", "running", "waiting_human"]);
  assert.deepEqual(allowedSourcesForTarget("succeeded"), ["running"]);
  assert.deepEqual(allowedSourcesForTarget("unknown"), []);
});

test("terminal statuses have no outgoing transitions", () => {
  for (const status of TERMINAL_JOB_STATUSES) {
    assert.equal(isTerminalJobStatus(status), true);
    for (const target of JOB_STATUSES) assert.equal(canTransition(status, target), false);
  }
  assert.equal(isTerminalJobStatus("running"), false);
});

test("application seam passes policy-approved guards and patch to one atomic executor", async () => {
  const calls: JobTransitionRequest[] = [];
  const app = createJobLifecycleApplication(async (request) => {
    calls.push(request);
    return { id: request.jobId, status: request.to };
  });

  const patch = { started_at: new Date("2026-08-04T00:00:00.000Z") };
  const result = await app.transitionJob("job-1", "running", patch);
  assert.deepEqual(result, { id: "job-1", status: "running" });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], {
    jobId: "job-1",
    to: "running",
    allowedFrom: ["provisioning"],
    patch,
  });
});

test("patch.status cannot override the target and never reaches persistence", async () => {
  let calls = 0;
  const app = createJobLifecycleApplication(async () => {
    calls += 1;
    return { id: "unexpected", status: "succeeded" };
  });

  await assert.rejects(
    () => app.transitionJob("job-status-patch", "running", { status: "succeeded" }),
    /patch must not include status/,
  );
  assert.equal(calls, 0);
});

test("unknown targets fail before persistence and stale terminal events are idempotent", async () => {
  const calls: JobTransitionRequest[] = [];
  let status = "running";
  const app = createJobLifecycleApplication(async (request) => {
    calls.push(request);
    if (!request.allowedFrom.includes(status as (typeof JOB_STATUSES)[number])) return null;
    status = request.to;
    return { id: request.jobId, status };
  });

  await assert.rejects(() => app.transitionJob("job-2", "not-a-status"), /非法目标状态/);
  assert.equal(calls.length, 0, "invalid target must not issue SQL");

  assert.deepEqual(await app.transitionJob("job-2", "succeeded"), { id: "job-2", status: "succeeded" });
  assert.equal(status, "succeeded");
  assert.equal(await app.transitionJob("job-2", "succeeded"), null, "duplicate terminal event is a no-op");
  assert.equal(await app.transitionJob("job-2", "failed"), null, "late failure cannot overwrite success");
  assert.equal(status, "succeeded");
  assert.deepEqual(calls.map(({ to, allowedFrom }) => ({ to, allowedFrom })), [
    { to: "succeeded", allowedFrom: ["running"] },
    { to: "succeeded", allowedFrom: ["running"] },
    { to: "failed", allowedFrom: ["claimed", "provisioning", "running", "waiting_human"] },
  ]);
});

test("application seam exposes explicit recovery and bulk ports without bypassing callers", async () => {
  const calls: string[] = [];
  const app = createJobLifecycleApplication({
    transitionJob: async (request) => ({ id: request.jobId, status: request.to }),
    claimPendingJob: async (id) => {
      calls.push(`claim:${id}`);
      return { id, status: "claimed" };
    },
    retryTruncatedExecution: async (id, error) => {
      calls.push(`truncate:${id}:${error}`);
      return { id, status: "pending", error };
    },
    failExecution: async (id, attempt, error, outcome) => {
      calls.push(`fail:${id}:${attempt}:${error}:${outcome.reason}`);
      return { id, status: "failed", error };
    },
    reapExecutionTimeout: async () => {
      calls.push("reap-timeout");
      return [{ id: "timeout" }];
    },
    reapProvisionTimeout: async (seconds) => {
      calls.push(`reap-provision:${seconds}`);
      return [{ id: "provision" }];
    },
    reapLeaseOrphans: async () => {
      calls.push("reap-orphan");
      return [{ id: "orphan" }];
    },
    reapStalledExecution: async (seconds) => {
      calls.push(`reap-stall:${seconds}`);
      return [{ id: "stalled" }];
    },
    reapWaitingHumanTimeout: async (seconds) => {
      calls.push(`reap-waiting-human:${seconds}`);
      return [{ id: "human-timeout" }];
    },
    reconcileProvisioning: async () => {
      calls.push("reconcile-provision");
      return { requeued: [{ id: "reset" }], orphaned: [] };
    },
    reconcileRunning: async () => {
      calls.push("reconcile-running");
      return [{ id: "orphan" }];
    },
    cancelJob: async (id, error) => {
      calls.push(`cancel:${id}:${error}`);
      return { id, status: "cancelled" };
    },
    cancelJobsOnCanvas: async (id, error, preserve) => {
      calls.push(`canvas-cancel:${id}:${error}:${String(preserve)}`);
      return [{ id: "canvas-job" }];
    },
    cancelJobsForRuntimeImageVersion: async (id, error) => {
      calls.push(`image-cancel:${id}:${error}`);
      return [{ id: "image-job" }];
    },
  });

  assert.equal((await app.claimPendingJob("claim"))?.status, "claimed");
  assert.equal((await app.retryTruncatedExecution("truncate", "stream cut", {}, {}))?.status, "pending");
  assert.equal((await app.failExecution("fail", "owner", "boom", { reason: "exception" }))?.status, "failed");
  assert.deepEqual(await app.reapExecutionTimeout(), [{ id: "timeout" }]);
  assert.deepEqual(await app.reapProvisionTimeout(7), [{ id: "provision" }]);
  assert.deepEqual(await app.reapLeaseOrphans(), [{ id: "orphan" }]);
  assert.deepEqual(await app.reapStalledExecution(900), [{ id: "stalled" }]);
  assert.deepEqual(await app.reapWaitingHumanTimeout(1800), [{ id: "human-timeout" }]);
  assert.deepEqual(await app.reconcileProvisioning(), { requeued: [{ id: "reset" }], orphaned: [] });
  assert.deepEqual(await app.reconcileRunning(), [{ id: "orphan" }]);
  assert.equal((await app.cancelJob("cancel", "reason"))?.status, "cancelled");
  assert.deepEqual(await app.cancelJobsOnCanvas("canvas", "reason", true), [{ id: "canvas-job" }]);
  assert.deepEqual(await app.cancelJobsForRuntimeImageVersion("image", "revoked"), [{ id: "image-job" }]);
  assert.deepEqual(calls, [
    "claim:claim",
    "truncate:truncate:stream cut",
    "fail:fail:owner:boom:exception",
    "reap-timeout",
    "reap-provision:7",
    "reap-orphan",
    "reap-stall:900",
    "reap-waiting-human:1800",
    "reconcile-provision",
    "reconcile-running",
    "cancel:cancel:reason",
    "canvas-cancel:canvas:reason:true",
    "image-cancel:image:revoked",
  ]);
});

test("Reaper provision 超时先提交终态，再等待所有 provision 中止句柄完成", async () => {
  const calls: string[] = [];
  let releaseCancel!: () => void;
  const cancelDone = new Promise<void>((resolve) => {
    releaseCancel = resolve;
  });
  const unregister = registerProvisionCancellation("job-provision-timeout", {
    attemptId: "attempt-provision-timeout",
    abortController: new AbortController(),
    cancelProvision: async () => {
      calls.push("cancel-start");
      await cancelDone;
      calls.push("cancel-done");
    },
  });
  const db = Object.assign(
    ((strings: TemplateStringsArray) => {
      const query = strings.join(" ").replace(/\s+/gu, " ").trim();
      if (query.includes("UPDATE jobs SET status = 'failed'")) {
        calls.push("terminal-committed");
        return [{ id: "job-provision-timeout", sandbox_id: null }];
      }
      // #1315：新版先按到期筛选候选（两遍），再写终态；这里给出一条早已到期的候选。
      if (query.includes("attempt_state")) {
        return [{ id: "job-provision-timeout", claimed_at: "2020-01-01T00:00:00.000Z",
          attempt_state: null, budget_sec: 60 }];
      }
      if (query.includes("SELECT j.id")) {
        return [{ id: "job-provision-timeout", claimed_at: "2020-01-01T00:00:00.000Z" }];
      }
      // 本测试只验证生命周期顺序，不需要构造活动 Attempt；生产适配器仍会
      // 对返回的超时行调用终态收口。
      return [];
    }) as unknown as typeof sql,
    { json: (value: unknown) => value },
  );
  try {
    const app = createSqlJobLifecycleApplication(db);
    const reap = app.reapProvisionTimeout(1);
    for (let attempt = 0; attempt < 20 && !calls.includes("cancel-start"); attempt += 1) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    assert.deepEqual(calls, ["terminal-committed", "cancel-start"]);
    let returned = false;
    void reap.then(() => { returned = true; });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(returned, false);
    releaseCancel();
    assert.deepEqual(await reap, [{ id: "job-provision-timeout", sandbox_id: null }]);
    assert.deepEqual(calls, ["terminal-committed", "cancel-start", "cancel-done"]);
  } finally {
    releaseCancel();
    unregister();
  }
});

test("#1074 human response timeout only marks open requests overdue, never mutates execution or effects", async () => {
  const calls:Array<{query:string;values:unknown[]}>=[];
  const db=Object.assign(((strings:TemplateStringsArray,...values:unknown[])=>{
    const query=strings.join("?").replace(/\s+/gu," ").trim();
    calls.push({query,values});
    assert.match(query,/^UPDATE human_requests r SET overdue_at=/);
    return [];
  }) as unknown as typeof sql,{
    begin:async(work:(transaction:typeof sql)=>Promise<unknown>)=>work(db),
  });
  const application=createSqlJobLifecycleApplication(db);
  for(const budget of [0,-1,NaN,Infinity]) assert.deepEqual(await application.reapWaitingHumanTimeout(budget),[]);
  assert.equal(calls.length,0,"disabled or invalid reminders have no SQL or external effect");
  for(let tick=0;tick<2;tick++) assert.deepEqual(await application.reapWaitingHumanTimeout(1800),[]);
  assert.equal(calls.length,2);
  for(const {query,values} of calls) {
    assert.deepEqual(values,[1800]);
    assert.match(query,/j.status='waiting_human'/);
    assert.match(query,/r.status='open'/);
    assert.match(query,/r.overdue_at IS NULL/);
    assert.match(query,/::int\*interval '1 second'/);
    assert.doesNotMatch(query,/UPDATE jobs|job_attempt_effects|UPDATE job_attempts/);
  }
});

test("#1074 timeout does not claim a resource was destroyed or a human reply was accepted",async()=>{
  const calls:string[]=[];
  const db=Object.assign(((strings:TemplateStringsArray)=>{
    calls.push(strings.join("?"));return [{id:"reminder-only"}];
  }) as unknown as typeof sql,{begin:async(work:(transaction:typeof sql)=>Promise<unknown>)=>work(db)});
  assert.deepEqual(await createSqlJobLifecycleApplication(db).reapWaitingHumanTimeout(1),[]);
  assert.equal(calls.length,1);
  assert.doesNotMatch(calls[0],/resources_released_at|process_exited_at|resumed_at|reply_message_id|SET\s+status\s*=/);
});

test("reapStalledExecution casts interpolated stall seconds to int before * interval", async () => {
  const queries: string[] = [];
  const rawQueries: string[] = [];
  const db = Object.assign(
    ((strings: TemplateStringsArray) => {
      const query = strings.join(" ").replace(/\s+/gu, " ").trim();
      queries.push(query);
      rawQueries.push(strings.raw.join(" ").replace(/\s+/gu, " ").trim());
      return [];
    }) as unknown as typeof sql,
    { json: (value: unknown) => value },
  );
  const app = createSqlJobLifecycleApplication(db);
  assert.deepEqual(await app.reapStalledExecution(900), []);
  const stall = queries.find((query) => query.includes("产出停滞"));
  assert.ok(stall, "stall UPDATE must run");
  assert.match(stall, /::int\s*\*\s*interval '1 second'/);
  assert.doesNotMatch(
    stall,
    /END\s*\)\s*\*\s*interval/,
    "CASE/GREATEST result must not be multiplied as text",
  );
  const rawStall = rawQueries.find((query) => query.includes("产出停滞"));
  assert.ok(rawStall, "raw stall UPDATE must run");
  assert.match(
    rawStall,
    /CASE WHEN COALESCE\(NULLIF\(error, ''\), ''\) = '' THEN '' ELSE E'\\n' END \|\| '产出停滞（Reaper 判定）'/,
    "ordinary stall UPDATE must separate non-empty error with newline",
  );
});

test("#1508 Reaper SQL queries use bounded FOR UPDATE SKIP LOCKED batches on execution/lease/stall while keeping #1315 lock wait on provision", async () => {
  const queries: string[] = [];
  const db = Object.assign(
    ((strings: TemplateStringsArray) => {
      const query = strings.join(" ").replace(/\s+/gu, " ").trim();
      queries.push(query);
      return [];
    }) as unknown as typeof sql,
    { json: (value: unknown) => value },
  );
  const app = createSqlJobLifecycleApplication(db);
  await app.reapExecutionTimeout();
  await app.reapProvisionTimeout(300);
  await app.reapLeaseOrphans();
  await app.reapStalledExecution(900);

  const timeoutSql = queries.find((q) => q.includes("超时（Reaper 判定）"));
  const orphanSql = queries.find((q) => q.includes("lease 过期（Reaper 判定孤儿）"));
  const stallSql = queries.find((q) => q.includes("产出停滞（Reaper 判定）"));
  const provisionSelects = queries.filter((q) => q.includes("SELECT j.id") && q.includes("claimed_at"));
  assert.ok(timeoutSql && /FOR UPDATE OF jobs SKIP LOCKED/i.test(timeoutSql) && /LIMIT/i.test(timeoutSql));
  assert.ok(orphanSql && /FOR UPDATE OF jobs SKIP LOCKED/i.test(orphanSql) && /LIMIT/i.test(orphanSql));
  assert.ok(stallSql && /FOR UPDATE OF jobs SKIP LOCKED/i.test(stallSql) && /LIMIT/i.test(stallSql));
  assert.ok(provisionSelects.length >= 2 && provisionSelects.every((q) => /FOR UPDATE OF j\b/i.test(q) && !/SKIP LOCKED/i.test(q)));
});

test("#1508 reconcileRunning validates Attempt-scoped authoritative persisted_deferred receipt and rejects forged/settled receipts", async () => {
  const jobId = "94ca0d9c-1111-4222-8333-444444444444";
  const attemptId = "aaaaaaaa-1111-4222-8333-444444444444";
  const idempotencyKey = "bbbbbbbb-1111-4222-8333-444444444444";
  const validReceiptId = completionReceiptId(jobId, idempotencyKey);

  const runCase = async (scenario: {
    receiptRow: Record<string, unknown> | null;
    doneExists?: boolean;
  }) => {
    let updatedError: string | null = null;
    let attemptOutcome: Record<string, unknown> | null = null;
    const db = Object.assign(
      ((strings: TemplateStringsArray, ...values: unknown[]) => {
        const query = strings.join("?").replace(/\s+/gu, " ").trim();
        if (query.includes("UPDATE jobs SET status = 'orphan'")) {
          return [{ id: jobId, sandbox_id: null, type: "audit", canvas_id: null, project_id: "p1", priority: 0, error: "调度器重启（执行中断）", agent_snapshot_json: {} }];
        }
        if (query.includes("SELECT id FROM job_attempts WHERE job_id = ? AND status = 'active'")) {
          return [{ id: attemptId }];
        }
        if (query.includes("JOIN event_dedup d ON d.event_id = e.event_id")) {
          return scenario.receiptRow ? [scenario.receiptRow] : [];
        }
        if (query.includes("FROM events WHERE job_id = ? AND type = 'done'")) {
          return scenario.doneExists ? [{ present: 1 }] : [];
        }
        if (query.includes("UPDATE jobs SET error = COALESCE(error, '') || ?")) {
          updatedError = `调度器重启（执行中断）${String(values[0])}`;
          return [{ error: updatedError }];
        }
        if (query.includes("SELECT * FROM job_attempts WHERE job_id = ? AND status = 'active'")) {
          return [{
            id: attemptId, job_id: jobId, attempt_no: 1, status: "active", phase: "agent.effect_pending",
            sandbox_id: null, session_id: null, state_json: { version: 1, attempt_id: attemptId, job_id: jobId, attempt_no: 1, phase: "agent.effect_pending", replay_policy: "never", cancel_requested: false, current_effect_id: "run-1", sandbox_id: null, session_id: null, session_file: null, resource_labels: {}, snapshot_identity: {}, outcome: {} },
          }];
        }
        if (query.includes("UPDATE job_attempts SET status = ?")) {
          // values: [nextStatus, state_json, outcome_json, safeError, attempt.id]
          attemptOutcome = values[2] as Record<string, unknown>;
          return [{ id: attemptId, status: "orphan" }];
        }
        return [];
      }) as unknown as typeof sql,
      { json: (value: unknown) => value },
    );
    const rows = await createSqlJobLifecycleApplication(db).reconcileRunning();
    return { rows, updatedError, attemptOutcome };
  };

  // 1. Valid authoritative receipt bound to active Attempt -> annotated without fabricating succeeded.
  const valid = await runCase({
    receiptRow: {
      event_id: validReceiptId,
      attempt_id: attemptId,
      payload_json: {
        v: 1,
        operation: "mark_job_done",
        idempotency_key: idempotencyKey,
        status: "persisted_deferred",
        attempt_id: attemptId,
        result: { statusCode: 200, body: { accepted: true } },
      },
    },
  });
  assert.equal(valid.rows.length, 1);
  assert.match(String(valid.updatedError), /完成回执已接受但结算未完成/);
  assert.match(String(valid.updatedError), new RegExp(validReceiptId));
  assert.equal(valid.rows[0]?.error, valid.updatedError);
  assert.deepEqual(valid.attemptOutcome, {
    reason: "scheduler_restart",
    result: "执行上下文丢失",
    completion_receipt_accepted: true,
    completion_settlement_status: "unsettled",
    accepted_completion_receipt_ref: validReceiptId,
  });

  // 2. Forged/non-deterministic event_id or missing accepted result -> ignored.
  const forgedId = await runCase({
    receiptRow: {
      event_id: "99999999-1111-4222-8333-444444444444",
      attempt_id: attemptId,
      payload_json: {
        v: 1,
        operation: "mark_job_done",
        idempotency_key: idempotencyKey,
        status: "persisted_deferred",
        attempt_id: attemptId,
        result: { statusCode: 200, body: { accepted: true } },
      },
    },
  });
  assert.equal(forgedId.updatedError, null);
  assert.deepEqual(forgedId.attemptOutcome, { reason: "scheduler_restart", result: "执行上下文丢失" });

  const missingResult = await runCase({
    receiptRow: {
      event_id: validReceiptId,
      attempt_id: attemptId,
      payload_json: {
        v: 1,
        operation: "mark_job_done",
        idempotency_key: idempotencyKey,
        status: "persisted_deferred",
        attempt_id: attemptId,
      },
    },
  });
  assert.equal(missingResult.updatedError, null);
  assert.deepEqual(missingResult.attemptOutcome, { reason: "scheduler_restart", result: "执行上下文丢失" });

  // 3. Same Attempt already has a done event -> not marked unsettled.
  const settled = await runCase({
    doneExists: true,
    receiptRow: {
      event_id: validReceiptId,
      attempt_id: attemptId,
      payload_json: {
        v: 1,
        operation: "mark_job_done",
        idempotency_key: idempotencyKey,
        status: "persisted_deferred",
        attempt_id: attemptId,
        result: { statusCode: 200, body: { accepted: true } },
      },
    },
  });
  assert.equal(settled.updatedError, null);
  assert.deepEqual(settled.attemptOutcome, { reason: "scheduler_restart", result: "执行上下文丢失" });
});

test("lock-order contract keeps Canvas-aware event ingress out of Job-first transactions", () => {
  assert.match(architectureDoc, /Event ingress \(Job-only\).*job-only side effects.*commit/s);
  assert.match(architectureDoc, /never acquire Canvas under an already-held Job lock/i);
  assert.match(architectureDoc, /Canvas-aware target.*commit/s);
  assert.match(architectureDoc, /append and semantic effects are one atomic transaction/);
  assert.match(architectureDoc, /Event-ingestion second slice/);
  assert.doesNotMatch(architectureDoc, /ingestEvent.*applySideEffects.*migration\s+debt/s);
  assert.doesNotMatch(architectureDoc, /compatibility facade/i);
  assert.match(architectureDoc, /rejects a `patch\.status` property/);
});

test("#1950 reaper UPDATE WHERE clauses re-check status, lease/heartbeat/events, and completion guards", async () => {
  const queries: string[] = [];
  const db = Object.assign(
    ((strings: TemplateStringsArray) => {
      queries.push(strings.join(" ").replace(/\s+/gu, " ").trim());
      return [];
    }) as unknown as typeof sql,
    { json: (value: unknown) => value },
  );
  const app = createSqlJobLifecycleApplication(db);
  await app.reapExecutionTimeout();
  await app.reapLeaseOrphans();
  await app.reapStalledExecution(900);

  const afterUpdate = (label: string, query: string | undefined): string => {
    assert.ok(query, `${label} query must exist`);
    const index = query.indexOf("UPDATE jobs");
    assert.ok(index >= 0, `${label} query must contain UPDATE jobs`);
    return query.slice(index);
  };
  const assertCompletionGuards = (label: string, updateSql: string) => {
    assert.match(updateSql, /lease_expires_at\s*=\s*NULL/i, `${label} must clear lease_expires_at`);
    assert.match(updateSql, /heartbeat_at\s*=\s*NULL/i, `${label} must clear heartbeat_at`);
    assert.match(
      updateSql,
      /NOT EXISTS\s*\(\s*SELECT 1 FROM job_attempts a WHERE a\.job_id = jobs\.id AND a\.status = 'succeeded'\s*\)/i,
      `${label} must re-check no succeeded Attempt inside UPDATE WHERE`,
    );
    assert.match(
      updateSql,
      /NOT EXISTS\s*\(\s*SELECT 1 FROM events e WHERE e\.job_id = jobs\.id AND e\.type = 'done'\s*\)/i,
      `${label} must re-check no done event inside UPDATE WHERE`,
    );
  };

  const timeoutUpdate = afterUpdate(
    "reapExecutionTimeout",
    queries.find((q) => q.includes("超时（Reaper 判定）") && q.includes("FOR UPDATE OF jobs SKIP LOCKED")),
  );
  assert.match(timeoutUpdate, /jobs\.status IN \('claimed','provisioning','running'\)/i);
  assert.match(timeoutUpdate, /jobs\.started_at IS NOT NULL/i);
  assertCompletionGuards("reapExecutionTimeout", timeoutUpdate);

  const orphanUpdate = afterUpdate(
    "reapLeaseOrphans",
    queries.find((q) => q.includes("lease 过期（Reaper 判定孤儿）") && q.includes("FOR UPDATE OF jobs SKIP LOCKED")),
  );
  assert.match(orphanUpdate, /jobs\.status = 'running'/i);
  assert.match(orphanUpdate, /jobs\.lease_expires_at IS NOT NULL/i);
  assert.match(orphanUpdate, /jobs\.lease_expires_at < now\(\)/i);
  assert.match(orphanUpdate, /jobs\.heartbeat_at/i);
  assert.match(orphanUpdate, /max\(e\.created_at\)/i);
  assertCompletionGuards("reapLeaseOrphans", orphanUpdate);

  const inflightUpdate = afterUpdate(
    "reapStalledExecution(inflight)",
    queries.find(
      (q) =>
        q.includes("UPDATE jobs SET status = 'failed'") &&
        q.includes("tool=") &&
        q.includes("FOR UPDATE OF jobs SKIP LOCKED"),
    ),
  );
  assert.match(inflightUpdate, /jobs\.status = 'running'/i);
  assertCompletionGuards("reapStalledExecution(inflight)", inflightUpdate);

  const stallUpdate = afterUpdate(
    "reapStalledExecution(stall)",
    queries.find((q) => q.includes("产出停滞（Reaper 判定）") && q.includes("FOR UPDATE OF jobs SKIP LOCKED")),
  );
  assert.match(stallUpdate, /jobs\.status = 'running'/i);
  assertCompletionGuards("reapStalledExecution(stall)", stallUpdate);
});

test("#1950 schema trigger, finalizeJob lease clearing/audit, and reaper canvas_nodes guard", () => {
  const schemaSql = readFileSync(new URL("../../../../../database/schema.sql", import.meta.url), "utf8");
  assert.match(schemaSql, /CREATE OR REPLACE FUNCTION deepsonar_guard_job_terminal_status\(\)/);
  assert.match(schemaSql, /CREATE TRIGGER jobs_guard_terminal_status\s+BEFORE UPDATE OF status ON jobs/s);
  assert.match(schemaSql, /OLD\.status IN \('succeeded', 'cancelled'\)/);
  assert.match(schemaSql, /ERRCODE = '23514'/);

  const coreSrc = readFileSync(new URL("../../core.ts", import.meta.url), "utf8");
  const finalizeStart = coreSrc.indexOf("export async function finalizeJob(");
  assert.ok(finalizeStart >= 0, "finalizeJob must exist in core.ts");
  const finalizeBody = coreSrc.slice(finalizeStart, finalizeStart + 4500);
  assert.match(finalizeBody, /lease_expires_at\s*=\s*NULL,\s*heartbeat_at\s*=\s*NULL/);
  assert.match(finalizeBody, /recordJobStatusTransitionAudit\(/);
  assert.match(finalizeBody, /trigger:\s*"finalize"/);

  const reaperSrc = readFileSync(new URL("../../reaper.ts", import.meta.url), "utf8");
  assert.match(
    reaperSrc,
    /UPDATE canvas_nodes SET status = 'failed', updated_at = now\(\)\s+WHERE job_id = \$\{jobId\} AND node_type = ANY\(\$\{\["job", "intent", "report"\]\}\)\s+AND status NOT IN \('succeeded', 'cancelled'\)/,
  );
});

test("lockCanvasForConvergence uses FOR NO KEY UPDATE to avoid 40P01 with jobs FK checks", () => {
  const coreSrc = readFileSync(new URL("../../core.ts", import.meta.url), "utf8");
  const fnStart = coreSrc.indexOf("export async function lockCanvasForConvergence(");
  assert.ok(fnStart >= 0, "lockCanvasForConvergence must exist in core.ts");
  const fnEnd = coreSrc.indexOf("\n}", fnStart);
  assert.ok(fnEnd > fnStart);
  const fnBody = coreSrc.slice(fnStart, fnEnd + 2);
  assert.match(fnBody, /SELECT id FROM canvases WHERE id = \$\{canvasId\} FOR NO KEY UPDATE/);
  assert.doesNotMatch(fnBody, /FOR UPDATE\b/);
});
