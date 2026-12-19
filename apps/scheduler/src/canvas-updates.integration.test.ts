import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import postgres from "postgres";

const url = process.env.TEST_DATABASE_URL?.trim();

test("Canvas 同目标并发建账只重试已回滚的意图，不重发未知效果或切换 Attempt", {
  skip: !url && "TEST_DATABASE_URL 未设置", timeout: 30_000,
}, async (t) => {
  const database = new URL(url!);
  database.pathname = "/postgres";
  const admin = postgres(database.toString(), { max: 1 });
  const name = `canvas_delivery_${randomUUID().replaceAll("-", "")}`;
  await admin.unsafe(`CREATE DATABASE "${name}"`);
  database.pathname = `/${name}`;
  process.env.DATABASE_URL = database.toString();
  const { sql, migrate } = await import("./db.js");
  try {
    await migrate();
    const { createAttempt } = await import("./domains/job-attempt/index.js");
    const { forwardCanvasEvent, subscribeCanvasUpdates } = await import("./canvas-updates.js");
    const { DB_CONFLICT_MAX_ATTEMPTS } = await import("./db-conflict-retry.js");
    const project = randomUUID(), canvas = randomUUID(), source = randomUUID();
    const a = randomUUID(), b = randomUUID();
    await sql`INSERT INTO projects(id, name) VALUES (${project}, 'canvas delivery')`;
    await sql`INSERT INTO canvases(id, project_id, title) VALUES (${canvas}, ${project}, 'delivery')`;
    for (const job of [source, a, b]) {
      await sql`INSERT INTO jobs(id, project_id, canvas_id, type, status, agent_snapshot_json)
        VALUES (${job}, ${project}, ${canvas}, 'audit', 'running', '{}')`;
    }
    const start = async (job: string) => String((await sql.begin(tx => createAttempt(tx as unknown as typeof sql, job))).id);
    const first = await start(a), second = await start(b);
    // Commit before subscribing so each notice below can be awaited deterministically.
    const nodes = Array.from({ length: 6 }, () => randomUUID());
    for (const id of nodes) {
      await sql`INSERT INTO canvas_nodes(id, canvas_id, job_id, node_type, title, verification_status)
        VALUES (${id}, ${canvas}, ${source}, 'fact', 'fixture', 'unverified')`;
    }
    const forward = (id: string) => forwardCanvasEvent(JSON.stringify({
      canvas_id: canvas, job_id: source, node_id: id, node_type: "fact",
    }));
    const sends: string[] = [];
    const record = (job: string) => async (message: string) => {
      const node = message.match(/^node_id: (.*)$/m)?.[1];
      sends.push(`${node}:${job}`);
      if (node === nodes[3]) throw Object.assign(new Error("send outcome unknown"), { code: "40P01" });
    };
    const unsubscribeOld = await subscribeCanvasUpdates(canvas, a, first, record(a));
    const unsubscribeB = await subscribeCanvasUpdates(canvas, b, second, record(b));

    // Sequence increments survive rollback. Fail after the planned row, inside beginEffect.
    await sql.unsafe(`
      CREATE SEQUENCE intent_calls;
      CREATE FUNCTION fail_intent() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF nextval('intent_calls') = 1 OR NEW.resource_identity_json->>'source_node_id' = '${nodes[2]}' THEN
          RAISE EXCEPTION 'private diagnostic marker' USING ERRCODE = '40P01';
        END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER inject_conflict BEFORE INSERT ON job_attempt_effects
        FOR EACH ROW WHEN (NEW.effect_kind = 'canvas_delivery') EXECUTE FUNCTION fail_intent();
    `);
    await Promise.all([forward(nodes[0]), forward(nodes[1])]);
    await forward(nodes[0]);
    const pairs = nodes.slice(0, 2).flatMap(node => [`${node}:${a}`, `${node}:${b}`]).sort();
    assert.deepEqual([...sends].sort(), pairs);
    const rows = await sql`SELECT b.source_node_id, b.target_job_id, b.delivery_status, e.status
      FROM canvas_broadcasts b JOIN job_attempt_effects e USING (attempt_id, effect_id)`;
    assert.deepEqual(rows.map(row => `${row.source_node_id}:${row.target_job_id}`).sort(), pairs);
    assert.ok(rows.every(row => row.delivery_status === "injected" && row.status === "settled"));
    const calls = async () => Number((await sql`SELECT last_value FROM intent_calls`)[0].last_value);
    assert.equal(await calls(), 5);

    unsubscribeB();
    const warnings = t.mock.method(console, "warn", () => {});
    await forward(nodes[2]);
    assert.equal(await calls(), 5 + DB_CONFLICT_MAX_ATTEMPTS);
    assert.equal((await sql`SELECT id FROM canvas_broadcasts WHERE source_node_id = ${nodes[2]}`).length, 0);
    const diagnostic = JSON.stringify(warnings.mock.calls.map(call => call.arguments));
    for (const value of ["canvas_broadcast_intent", source, a, first, nodes[2], "40P01"]) assert.ok(diagnostic.includes(value));
    assert.doesNotMatch(diagnostic, /private diagnostic marker/);

    await forward(nodes[3]);
    await forward(nodes[3]);
    assert.equal(sends.length, 5);
    const [unknown] = await sql`SELECT b.delivery_status, b.error, e.status FROM canvas_broadcasts b
      JOIN job_attempt_effects e USING (attempt_id, effect_id) WHERE source_node_id = ${nodes[3]}`;
    assert.equal(unknown.delivery_status, "unknown");
    assert.equal(unknown.status, "unknown");
    assert.doesNotMatch(unknown.error, /send outcome unknown/);
    const lastWarning = JSON.stringify(warnings.mock.calls.at(-1)?.arguments);
    assert.ok(lastWarning.includes("delivery_unknown") && lastWarning.includes(nodes[3]));
    assert.doesNotMatch(lastWarning, /send outcome unknown/);

    await sql`UPDATE job_attempts SET status = 'cancelled' WHERE id = ${first}`;
    const replacement = await start(a);
    await forward(nodes[4]);
    assert.equal(sends.length, 5, "a stale subscription cannot follow the next Attempt");
    const unsubscribeNew = await subscribeCanvasUpdates(canvas, a, replacement, record(a));
    unsubscribeOld();
    await forward(nodes[4]);
    assert.equal(sends.length, 6);
    assert.equal((await sql`SELECT attempt_id FROM canvas_broadcasts WHERE source_node_id = ${nodes[4]}`)[0].attempt_id, replacement);

    // send resolves, but neither injected nor the fallback unknown can be committed.
    const errors = t.mock.method(console, "error", () => {});
    await sql.unsafe(`
      CREATE FUNCTION fail_settlement() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        RAISE EXCEPTION 'private settlement marker' USING ERRCODE = '40P01';
      END $$;
      CREATE TRIGGER reject_settlement BEFORE UPDATE OF delivery_status ON canvas_broadcasts
        FOR EACH ROW WHEN (NEW.source_node_id = '${nodes[5]}') EXECUTE FUNCTION fail_settlement();
    `);
    await forward(nodes[5]);
    await forward(nodes[5]);
    assert.equal(sends.filter(pair => pair === `${nodes[5]}:${a}`).length, 1);
    const pending = await sql`SELECT b.delivery_status, b.delivered_at, e.status, e.replay_policy, e.effect_id
      FROM canvas_broadcasts b JOIN job_attempt_effects e USING (attempt_id, effect_id)
      WHERE b.source_node_id = ${nodes[5]}`;
    assert.equal(pending.length, 1);
    assert.equal(pending[0].delivery_status, "planned");
    assert.equal(pending[0].delivered_at, null);
    assert.equal(pending[0].status, "effect_pending");
    assert.equal(pending[0].replay_policy, "never");
    assert.equal(errors.mock.callCount(), 1);
    const failedSettlement = JSON.stringify(errors.mock.calls[0].arguments);
    for (const value of ["unknown_settlement", nodes[5], a, replacement, pending[0].effect_id]) {
      assert.ok(failedSettlement.includes(value));
    }
    assert.doesNotMatch(failedSettlement, /private settlement marker/);
    unsubscribeNew();

    // #1671: pre-write StdinClosedBeforeWriteError settles canvas_delivery as settled(external_effect=false) + failed.
    const { STDIN_CLOSED_BEFORE_WRITE_CODE, StdinClosedBeforeWriteError } = await import("@deepsonar/runtime-sandbox");
    const preWriteNode = randomUUID();
    await sql`INSERT INTO canvas_nodes(id, canvas_id, job_id, node_type, title, verification_status)
      VALUES (${preWriteNode}, ${canvas}, ${source}, 'fact', 'pre-write closed stdin', 'unverified')`;
    const unsubscribeClosed = await subscribeCanvasUpdates(canvas, a, replacement, async () => {
      throw new StdinClosedBeforeWriteError();
    });
    await forward(preWriteNode);
    await forward(preWriteNode);
    const [closedRow] = await sql`
      SELECT b.delivery_status, b.delivered_at, e.status, e.settlement_json
      FROM canvas_broadcasts b JOIN job_attempt_effects e USING (attempt_id, effect_id)
      WHERE b.source_node_id = ${preWriteNode}`;
    assert.equal(closedRow.delivery_status, "failed");
    assert.equal(closedRow.delivered_at, null);
    assert.equal(closedRow.status, "settled");
    assert.deepEqual(closedRow.settlement_json, {
      delivery_status: "not_sent",
      external_effect: false,
      reason: "stdin_closed_before_write",
    });
    unsubscribeClosed();

    // #1671 [P2]: ordinary Error carrying matching code/externalEffect fields must stay unknown and never replay.
    const forgedNode = randomUUID();
    await sql`INSERT INTO canvas_nodes(id, canvas_id, job_id, node_type, title, verification_status)
      VALUES (${forgedNode}, ${canvas}, ${source}, 'fact', 'forged closed stdin', 'unverified')`;
    let forgedCalls = 0;
    const unsubscribeForged = await subscribeCanvasUpdates(canvas, a, replacement, async () => {
      forgedCalls += 1;
      throw Object.assign(new Error("agent stdin 已关闭，无法追加消息"), {
        code: STDIN_CLOSED_BEFORE_WRITE_CODE,
        externalEffect: false,
      });
    });
    await forward(forgedNode);
    await forward(forgedNode);
    assert.equal(forgedCalls, 1);
    const [forgedRow] = await sql`
      SELECT b.delivery_status, b.delivered_at, e.status, e.settlement_json
      FROM canvas_broadcasts b JOIN job_attempt_effects e USING (attempt_id, effect_id)
      WHERE b.source_node_id = ${forgedNode}`;
    assert.equal(forgedRow.delivery_status, "unknown");
    assert.equal(forgedRow.delivered_at, null);
    assert.equal(forgedRow.status, "unknown");
    assert.deepEqual(forgedRow.settlement_json, { result: "unknown_effect" });
    unsubscribeForged();
  } finally {
    await sql.end({ timeout: 2 });
    await admin.unsafe(`DROP DATABASE "${name}" WITH (FORCE)`);
    await admin.end({ timeout: 2 });
  }
});
