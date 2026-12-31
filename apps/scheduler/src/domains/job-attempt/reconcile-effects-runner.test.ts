import test from "node:test";
import assert from "node:assert/strict";
import type { MigrationConnection } from "../../migration-runner.js";
import {
  countUnsettledEffects,
  reconcileCanvasEffects,
  runEffectReconcile,
  scanUnknownEffects,
  settleEffectByOperator,
} from "./reconcile-effects-runner.js";

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

interface Row {
  id: string;
  effect_kind: string;
  attempt_status: string | null;
  sandbox_id: string | null;
  usage_rows: number | null;
  awaiting_usage?: boolean;
  canvas_node_id: string | null;
  canvas_receipt_present?: boolean;
  canvas_delivery_delivered?: boolean | null;
}

function fakeDb(initial: Row[]) {
  const remaining = new Map(initial.map((row) => [row.id, row]));
  const statements: string[] = [];
  const db = Object.assign(
    async () => [],
    {
      unsafe: async (sql: string) => {
        statements.push(sql);
        if (sql.includes("FROM job_attempt_effects e")) return [...remaining.values()];
        if (sql.startsWith("\nUPDATE job_attempt_effects") || sql.includes("UPDATE job_attempt_effects")) {
          // Only rows still unknown/effect_pending can be settled; the SQL guard is asserted separately.
          const ids = [...sql.matchAll(/'([0-9a-f-]{36})'/gu)].map((match) => match[1]);
          const settled = ids.filter((id) => remaining.has(id));
          for (const id of settled) remaining.delete(id);
          return settled.map((id) => ({ id }));
        }
        throw new Error(`unexpected statement: ${sql.slice(0, 60)}`);
      },
    },
  ) as unknown as MigrationConnection;
  return { db, statements, remaining };
}

const agentRuns = (count: number): Row[] => Array.from({ length: count }, (_, index) => ({
  id: uuid(index + 1), effect_kind: "agent_run", attempt_status: "failed", sandbox_id: null, usage_rows: 0, canvas_node_id: null,
}));

test("scan is read-only and reports the residue instead of hundreds of rows", async () => {
  const rows = [
    ...agentRuns(3),
    { id: uuid(90), effect_kind: "gateway_model_request", attempt_status: "failed", sandbox_id: null, usage_rows: 0, canvas_node_id: null },
  ];
  const { db, statements } = fakeDb(rows);
  const result = await runEffectReconcile(db, { action: "scan", operation_id: "op-scan" });
  assert.equal(result.action, "scan");
  assert.equal(result.applied, 0);
  assert.equal(result.remaining_unknown, 4);
  assert.equal(result.summary.auto_count, 0);
  assert.equal(result.summary.undecided_count, 4);
  assert.deepEqual(result.summary.undecided[0].missing, ["exact_host_destroy_receipt"]);
  assert.equal(result.ok, false, "an undecided residue keeps the gate closed");
  assert.equal(statements.some((sql) => sql.includes("UPDATE")), false, "scan must never write");
});

test("apply settles only provable effects, records audit fields and stays idempotent", async () => {
  const { db, statements, remaining } = fakeDb([
    ...agentRuns(4).map(row => ({ ...row, effect_kind: "canvas_delivery", canvas_node_id: `node-${row.id}`, canvas_receipt_present: true, canvas_delivery_delivered: true })),
    { id: uuid(50), effect_kind: "gateway_model_request", attempt_status: "failed", sandbox_id: null, usage_rows: 2, canvas_node_id: null },
    { id: uuid(60), effect_kind: "gateway_model_request", attempt_status: "failed", sandbox_id: null, usage_rows: 0, canvas_node_id: null },
    ...agentRuns(2).map((row, index) => ({ ...row, id: uuid(70 + index) })),
  ]);
  const first = await runEffectReconcile(db, { action: "apply", operation_id: "op-42" });
  assert.equal(first.applied, 5);
  assert.equal(first.remaining_unknown, 3, "the unprovable request and runs stay unknown");
  assert.deepEqual(first.summary.undecided.map((row) => row.effect_id), [uuid(60), uuid(70), uuid(71)]);
  assert.equal(first.ok, false);

  const updates = statements.filter((sql) => sql.includes("UPDATE job_attempt_effects"));
  assert.equal(updates.length, 5, "four distinct canvas node receipts and one usage receipt form five settlement groups");
  const deliveryUpdates = updates.filter(sql => sql.includes('"outcome":"delivered"'));
  assert.equal(deliveryUpdates.length, 4);
  for (const row of agentRuns(4)) {
    assert.equal(deliveryUpdates.filter(sql => sql.includes(`"canvas_node_id":"node-${row.id}"`)).length, 1);
  }
  for (const sql of updates) {
    assert.match(sql, /status IN \('unknown', 'effect_pending'\)/u, "a concurrent kernel settlement must win");
    assert.match(sql, /reconcile_operation_id/u);
    assert.match(sql, /"reconcile_operation_id":"op-42"/u, "the operation id is recorded on the row");
    assert.doesNotMatch(sql, /status = 'unknown'/u, "settling must never move a row back to unknown");
    assert.ok(!sql.includes(uuid(70)) && !sql.includes(uuid(71)), "unproven runs never enter a settlement statement");
  }

  const second = await runEffectReconcile(db, { action: "apply", operation_id: "op-43" });
  assert.equal(second.applied, 0, "a re-run settles nothing new");
  assert.equal(second.remaining_unknown, 3);
  assert.deepEqual([...remaining.keys()], [uuid(60), uuid(70), uuid(71)]);
});

test("有无沙箱编号的创建记录都保留，跨批次的回执和待核实用量不能抵消阻塞", async () => {
  for (const sandbox_id of [null, "sb-2050"]) {
    const [first, second, provision, usage] = agentRuns(4);
    const { db, remaining } = fakeDb([
      ...[first, second].map(row => ({ ...row, effect_kind: "gateway_model_request", usage_rows: 1 })),
      { ...provision, effect_kind: "provision", sandbox_id },
      { ...usage, effect_kind: "gateway_model_request", usage_rows: null, awaiting_usage: true },
    ]);
    for (const action of ["scan", "apply"] as const) {
      const batch = await runEffectReconcile(db, { action, operation_id: "limited-2050", limit: 1 });
      assert.equal(batch.ok, false);
      assert.equal(batch.settlement_state, "scan_incomplete");
      assert.equal(batch.applied, action === "scan" ? 0 : 1);
      assert.equal(batch.summary.auto_count, 1);
      assert.equal(batch.usage_awaiting_verification_count, 0);
    }
    for (const action of ["scan", "apply"] as const) {
      const batch = await runEffectReconcile(db, { action, operation_id: "full-2050" });
      assert.equal(batch.ok, false);
      assert.equal(batch.settlement_state, "blocked_undecided");
      assert.equal(batch.blocking_undecided_count, 1);
      assert.equal(batch.usage_awaiting_verification_count, 1);
      assert.deepEqual(batch.summary.undecided[0], {
        effect_id: provision.id, effect_kind: "provision",
        missing: [sandbox_id ? "exact_host_destroy_receipt" : "host_provision_terminal_receipt"],
      });
    }
    assert.deepEqual([...remaining.keys()], [provision.id, usage.id]);
  }
});

test("恰好一批可结清的记录在扫描时待执行，写入后才报告清空", async () => {
  const { db } = fakeDb([{ ...agentRuns(1)[0], effect_kind: "gateway_model_request", usage_rows: 1 }]);
  const request = { operation_id: "one-batch", limit: 1 };
  const scan = await runEffectReconcile(db, { ...request, action: "scan" });
  assert.equal(scan.ok, true);
  assert.equal(scan.backlog_clear, false);
  assert.equal(scan.settlement_state, "pending_apply");
  const applied = await runEffectReconcile(db, { ...request, action: "apply" });
  assert.equal(applied.applied, 1);
  assert.equal(applied.backlog_clear, true);
  assert.equal(applied.settlement_state, "all_settled");
});

test("invalid requests are refused before any statement runs", async () => {
  const { db, statements } = fakeDb(agentRuns(1));
  await assert.rejects(runEffectReconcile(db, { action: "apply" } as never), /INVALID_RECONCILE_OPERATION_ID/u);
  await assert.rejects(runEffectReconcile(db, { action: "apply", operation_id: "bad id!" }), /INVALID_RECONCILE_OPERATION_ID/u);
  await assert.rejects(runEffectReconcile(db, { action: "apply", operation_id: "op", limit: 0 }), /INVALID_RECONCILE_LIMIT/u);
  await assert.rejects(runEffectReconcile(db, { action: "apply", operation_id: "op", limit: 10_000_000 }), /INVALID_RECONCILE_LIMIT/u);
  await assert.rejects(runEffectReconcile(db, { action: "delete" as never, operation_id: "op" }), /INVALID_RECONCILE_ACTION/u);
  assert.equal(statements.length, 0);
});

test("a scan never touches rows outside the unknown/effect_pending window", async () => {
  const { db, statements } = fakeDb(agentRuns(1));
  await scanUnknownEffects(db, 10);
  assert.equal(statements.length, 1, "a scan issues exactly one statement");
  assert.match(statements[0], /WHERE e\.status IN \('unknown', 'effect_pending'\)/u);
  assert.match(statements[0], /LIMIT 11$/u, "额外一条只用于判断是否还有下一批");
  assert.doesNotMatch(statements[0], /UPDATE|DELETE|INSERT/u, "scan must stay read-only");
});

test("operator settlement records the reason and never replays the effect", async () => {
  const statements: string[] = [];
  const db = Object.assign(async (strings: TemplateStringsArray) => {
    statements.push(strings.join("?"));
    return [];
  }, {
    unsafe: async (sql: string) => {
      statements.push(sql);
      if (sql.includes("UPDATE job_attempt_effects")) return [{ id: "b3f5c1a2-0000-4000-8000-000000000001" }];
      if (sql.includes("count(*)")) return [{ count: 1 }];
      return [];
    },
  }) as unknown as MigrationConnection;

  const result = await settleEffectByOperator(db, {
    effect_id: "b3f5c1a2-0000-4000-8000-000000000001",
    outcome: "not_applied",
    evidence: "sandbox gone from the host; no model request was sent per gateway log",
    operation_id: "operator-899",
  });
  assert.equal(result.settled, true);
  const sql = statements.join("\n");
  assert.match(sql, /"reconciled_by":"operator-settlement"/);
  assert.match(sql, /"reconcile_operation_id":"operator-899"/);
  assert.match(sql, /"operator_evidence":"sandbox gone/);
  assert.match(sql, /WHERE e\.id = '[0-9a-f-]{36}'::uuid/);
  assert.match(sql, /e\.status IN \('unknown', 'effect_pending'\)/);
  // #908 review: a still-active attempt keeps kernel ownership of its effects
  assert.match(sql, /a\.status = 'active'/);
  // never touches replay_policy: settling records a fact, it does not authorise a replay
  assert.doesNotMatch(sql, /replay_policy\s*=/);
});

test("a already-settled effect is reported as not settled instead of being rewritten", async () => {
  const db = Object.assign(async () => [], { unsafe: async () => [] }) as unknown as MigrationConnection;
  const result = await settleEffectByOperator(db, {
    effect_id: "b3f5c1a2-0000-4000-8000-000000000002",
    outcome: "not_applied",
    evidence: "confirmed by the operator after inspecting the sandbox listing",
    operation_id: "operator-899",
  });
  assert.equal(result.settled, false);
});

test("operator settlement refuses weak input instead of accepting a guess", async () => {
  const db = Object.assign(async () => [], { unsafe: async () => [] }) as unknown as MigrationConnection;
  await assert.rejects(
    () => settleEffectByOperator(db, { effect_id: "not-a-uuid", outcome: "not_applied", evidence: "long enough reason", operation_id: "op-1" }),
    /INVALID_EFFECT_ID/u,
  );
  await assert.rejects(
    () => settleEffectByOperator(db, { effect_id: "b3f5c1a2-0000-4000-8000-000000000001", outcome: "guessed" as never, evidence: "long enough reason", operation_id: "op-1" }),
    /INVALID_SETTLE_OUTCOME/u,
  );
  await assert.rejects(
    () => settleEffectByOperator(db, { effect_id: "b3f5c1a2-0000-4000-8000-000000000001", outcome: "not_applied", evidence: "short", operation_id: "op-1" }),
    /INVALID_SETTLE_EVIDENCE/u,
  );
});

test("an effect on a still-active attempt is left to the kernel", async () => {
  // The guard lives in SQL, so the observable contract is: the statement refuses active
  // attempts and the caller reports 'not settled' rather than overwriting the kernel.
  const statements: string[] = [];
  const db = Object.assign(async () => [], {
    unsafe: async (sql: string) => {
      statements.push(sql);
      return [];
    },
  }) as unknown as MigrationConnection;
  const result = await settleEffectByOperator(db, {
    effect_id: "b3f5c1a2-0000-4000-8000-000000000003",
    outcome: "not_applied",
    evidence: "operator inspected the host but the attempt is still running",
    operation_id: "operator-899-2",
  });
  assert.equal(result.settled, false, "an active attempt must not be settled from outside");
  assert.match(statements.join("\n"), /NOT EXISTS \(\s*SELECT 1 FROM job_attempts a WHERE a\.id = e\.attempt_id AND a\.status = 'active'/);
});


test("#1624 reconcileCanvasEffects 只结算可证据证明的非活跃兄弟效果，绝不改写 undecided 或 replay_policy", async () => {
  const statements: string[] = [];
  const usageId = uuid(103);
  const unboundId = uuid(104);
  const provId = "b3f5c1a2-0000-4000-8000-000000000101";
  const agentRunId = "b3f5c1a2-0000-4000-8000-000000000102";
  const db = Object.assign(async () => [], {
    unsafe: async (sql: string) => {
      statements.push(sql);
      if (sql.includes("FROM job_attempt_effects e")) {
        return [
          {
            id: usageId, effect_kind: "gateway_model_request", usage_rows: 1,
          },
          {
            id: unboundId, effect_kind: "provision", sandbox_id: null, usage_rows: 0,
          },
          {
            id: provId,
            effect_kind: "provision",
            attempt_status: "succeeded",
            sandbox_id: "sb-1624",
            usage_rows: 0,
            canvas_node_id: null,
            canvas_receipt_present: false,
            canvas_delivery_delivered: null,
          },
          {
            id: agentRunId,
            effect_kind: "agent_run",
            attempt_status: "succeeded",
            sandbox_id: "sb-1624",
            usage_rows: 0,
            canvas_node_id: null,
            canvas_receipt_present: false,
            canvas_delivery_delivered: null,
          },
        ];
      }
      if (sql.includes("UPDATE job_attempt_effects")) {
        return [{ id: usageId }];
      }
      return [];
    },
  }) as unknown as MigrationConnection;

  const result = await reconcileCanvasEffects(
    db,
    "11111111-1111-4111-8111-111111111111",
    "22222222-2222-4222-8222-222222222222",
    "human-continuation:req-1624",
  );
  assert.equal(result.applied, 1);
  assert.equal(result.remaining, 3);
  assert.deepEqual(result.remainingKinds, ["agent_run", "provision"]);
  const updateSql = statements.find((stmt) => stmt.includes("UPDATE job_attempt_effects")) ?? "";
  assert.match(updateSql, new RegExp(usageId));
  assert.doesNotMatch(updateSql, new RegExp(provId));
  assert.doesNotMatch(updateSql, new RegExp(unboundId));
  assert.doesNotMatch(updateSql, new RegExp(agentRunId));
  assert.match(updateSql, /"reconciled_by":"human-continuation-reconcile"/);
  assert.doesNotMatch(updateSql, /replay_policy\s*=/);
});

test("global count refuses missing or invalid query results rather than reporting zero", async () => {
  for (const rows of [
    [],
    [{ total: null, blocking: 0 }],
    [{ total: 1, blocking: null }],
    [{ total: -1, blocking: 0 }],
    [{ total: 1, blocking: 2 }],
    [{ total: "NaN", blocking: 0 }],
    [{ total: 0.5, blocking: 0 }],
  ]) {
    const db = Object.assign(async () => [], { unsafe: async () => rows }) as unknown as MigrationConnection;
    await assert.rejects(countUnsettledEffects(db), /INVALID_UNSETTLED_EFFECT_COUNT/);
  }
});

test("#1975 runEffectReconcile returns ok=true with settlement_state=unblocked_awaiting_usage when only awaiting-usage remains", async () => {
  const row = {
    id: "00000000-0000-4000-8000-000000000777",
    awaiting_usage: true,
    effect_kind: "gateway_model_request",
    attempt_status: "succeeded",
    sandbox_id: null,
    usage_rows: 0,
    canvas_node_id: null,
    canvas_receipt_present: false,
    canvas_delivery_delivered: null,
  };
  const db = Object.assign(async () => [], {
    unsafe: async () => [row],
  }) as unknown as MigrationConnection;
  const scanned = await runEffectReconcile(db, { action: "scan", operation_id: "op-awaiting-scan" });
  assert.equal(scanned.ok, true);
  assert.equal(scanned.blocking_undecided_count, 0);
  assert.equal(scanned.usage_awaiting_verification_count, 1);
  assert.equal(scanned.backlog_clear, false);
  assert.equal(scanned.settlement_state, "unblocked_awaiting_usage");

  const applied = await runEffectReconcile(db, { action: "apply", operation_id: "op-awaiting-apply" });
  assert.equal(applied.ok, true);
  assert.equal(applied.applied, 0);
  assert.equal(applied.blocking_undecided_count, 0);
  assert.equal(applied.usage_awaiting_verification_count, 1);
  assert.equal(applied.backlog_clear, false);
  assert.equal(applied.settlement_state, "unblocked_awaiting_usage");
});
