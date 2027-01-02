import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const coreSource = readFileSync(new URL("../../core.ts", import.meta.url), "utf8");
const sideEffectSource = readFileSync(new URL("./side-effects.ts", import.meta.url), "utf8");
const applicationSource = readFileSync(new URL("./application.ts", import.meta.url), "utf8");

test("event-ingestion owns semantic side effects behind explicit ports", () => {
  const facade = coreSource.match(/export async function applySideEffects\([\s\S]*?\n}\n/)?.[0];
  assert.ok(facade, "core composition root must keep applySideEffects wiring");
  assert.match(facade, /eventIngestionSideEffectApplication\.applySideEffects/);
  assert.ok(facade.length < 700, "core must not retain the semantic side-effect implementation");

  assert.doesNotMatch(coreSource, /SEMANTIC_TOOL_BY_EVENT|semanticJobContract|assertTerminalEventHistory/);
  assert.match(sideEffectSource, /assertTerminalEventHistory/);
  assert.match(
    sideEffectSource,
    /created_at >= COALESCE\([\s\S]*job_attempts[\s\S]*status = 'active'/,
    "terminal mutex must be scoped to the current Attempt, not the whole Job ledger",
  );
  assert.match(
    sideEffectSource,
    /jobStatusAtLock \?\? job\.status/,
    "running guard must use ingest lock-time status so same-turn follow-ups do not roll back a close",
  );
  assert.match(applicationSource, /orderSemanticIngestBundle/);
  // #2054：整包校验必须先于 Plan 预检与画布查询，不能等事务写入时才检查。
  const policy = applicationSource.indexOf("assertPayloadNulPolicy(envelope.type, envelope.payload)");
  assert.ok(policy >= 0 && policy < applicationSource.indexOf("if (options.preflightPlan)"));
  assert.ok(policy < applicationSource.indexOf("await resolveCanvasHint("));
  assert.match(coreSource, /assertPayloadNulPolicy\(type, payload\)[\s\S]*?storedEvent\(\{ type, payload \}\)[\s\S]*?preflightDeferredSideEffects\([^;]*stored\.payload\)/);
  assert.match(applicationSource, /const storedEnvelope = storedEvent\(envelope\)/);
  assert.match(applicationSource, /payload_json: storedEnvelope\.payload/);
  assert.match(applicationSource, /await sideEffects\(tx, jobId, storedEnvelope,/);
  assert.match(applicationSource, /attempt_id: ingest\.attemptId/);
  assert.match(applicationSource, /status = 'active'/);
  assert.match(applicationSource, /finalizedInThisIngest && envelope\.type === "done"/);
  assert.match(applicationSource, /shouldSkipTerminalAfterAcceptedHuman/);
  assert.match(applicationSource, /acceptedHumanInThisIngest/);
  assert.match(sideEffectSource, /createEventIngestionSideEffectApplication/);
  assert.match(sideEffectSource, /SET heartbeat_at = now\(\)/);
  assert.match(
    sideEffectSource,
    /SET lease_expires_at = now\(\) \+ \(\$\{config\.timeouts\.leaseTtlSec\}::int \* interval '1 second'\)[\s\S]*WHERE id = \$\{jobId\} AND status = 'running'/,
  );
  assert.match(sideEffectSource, /persistArtifact/);
  assert.match(sideEffectSource, /findingProposalToArtifact/);
  assert.match(sideEffectSource, /factProposalToArtifact/);
  assert.match(sideEffectSource, /findingVerification/);
  assert.match(sideEffectSource, /resolveAgentSnapshotForJob/);
  assert.doesNotMatch(sideEffectSource, /assertFrozenRuntimeImageLocal|blockHubOnMissingLocalImage/);
  assert.match(sideEffectSource, /isHubRuntimeImageResolutionError/);
  assert.match(
    sideEffectSource,
    /phase === "preflight" \? `intents\.\$\{index\}\.runtime_image_key` : "intents\.runtime_image_key"/,
    "preflight must report the per-intent path while apply keeps the shared path (#684)",
  );
  assert.match(
    sideEffectSource,
    /if \(key && !allowedImageKeySet\.has\(key\)\)[\s\S]{0,120}invalidRuntimeImage\(path, allowedImageKeys\)/,
    "a proposed runtime_image_key must be rejected before apply instead of failing at provision (#684)",
  );
  assert.match(sideEffectSource, /invalidRuntimeImage\(`intents\.\$\{index\}\.runtime_image_key`/);
  assert.match(
    sideEffectSource,
    /UPDATE canvas_nodes SET status = 'waiting_human'[\s\S]*node_type IN \('job', 'intent', 'report'\)/,
  );
  assert.match(sideEffectSource, /finalizeJob/);
  assert.doesNotMatch(sideEffectSource, /from ["'](?:\.\.\/)+core\.js["']/);
  assert.doesNotMatch(sideEffectSource, /import\(/);
  assert.match(applicationSource, /MAX_INGEST_LOCK_ATTEMPTS = 3/);
  assert.match(applicationSource, /isRetryableCanvasLockError\(error\) && attempt < MAX_INGEST_LOCK_ATTEMPTS - 1/);
  assert.match(applicationSource, /code === "40P01" \|\| code === "55P03"/);
});

test("canvas side effects connect fact, human, and fallback intent nodes with edges", () => {
  assert.match(
    sideEffectSource,
    /if \(edges\.length === 0\)[\s\S]{0,600}edgeType:\s*"from"/,
    "Hub intent without explicit from/depends_on references must fall back to a hub/root edge",
  );
  assert.match(
    sideEffectSource,
    /if \(!intentNode\)[\s\S]{0,450}node_type = ANY\(\$\{\["intent", "job"\]\}\)/,
    "emit_fact without intent_node_id must fall back to the job's intent/job node so a 'to' edge is created",
  );
  assert.match(
    sideEffectSource,
    /recordHumanRequest[\s\S]{0,1200}ports\.insertEdgeIfAbsent\(tx, jobNode\.canvas_id as string, jobNode\.id as string, humanNode\.id as string, "next"\)/,
    "request_human must link the requesting job/intent node to the created human node",
  );
});

test("#1997 plan-preflight reuses fresh prepared tasks with 0 tx-local prepares and falls back on drift", async () => {
  const {
    capturePlanPreflightStamp,
    isPreflightedPlanFresh,
    normalizeRuntimeImageVersionIds,
    resolvePreparedPlanTasks,
    runPlanPreflight,
    sha256CanonicalJson,
  } = await import("./plan-preflight.js");

  assert.equal(sha256CanonicalJson({ b: 1, a: [2, { d: 4, c: 3 }] }), sha256CanonicalJson({ a: [2, { c: 3, d: 4 }], b: 1 }));
  assert.deepEqual(
    normalizeRuntimeImageVersionIds([null, "bad-id", "11111111-1111-4111-8111-111111111111", "11111111-1111-4111-8111-111111111111"]),
    ["11111111-1111-4111-8111-111111111111"],
  );

  const imgId = "11111111-1111-4111-8111-111111111111";
  const state = {
    config_watermark: "aaa",
    trusted_selected_count: 1,
  };
  const ownerRow = { id: "owner-1", status: "running", agent_snapshot_json: { role_kind: "hub", v: 1 } };
  const canvasRow = { target_json: { plan_objective: { objective_id: "obj-1", revision: 1 } }, change_revision: "3", status: "active" };
  const events: string[] = [];
  const makeDb = (tag: string) => (async (strings: TemplateStringsArray) => {
    const query = strings.join(" ");
    if (query.includes("AS config_watermark")) { events.push(`${tag}:watermark`); return [{ ...state }]; }
    if (query.includes("project_knowledge_")) return []; // 嵌入水印的知识目录 SQL 片段。
    if (query.includes("FROM canvases WHERE id")) { events.push(`${tag}:canvas`); return [{ ...canvasRow }]; }
    if (query.includes("FROM jobs")) { events.push(`${tag}:owner`); return [{ ...ownerRow }]; }
    throw new Error(`Unexpected query: ${query}`);
  }) as never;

  const stamp = await capturePlanPreflightStamp(makeDb("cap"), { canvasId: "c1", projectId: "p1", planJobId: "owner-1" });
  assert.ok(stamp);
  assert.deepEqual(events, ["cap:canvas", "cap:owner", "cap:watermark"]);

  events.length = 0;
  const tasks = [{ id: "t1" }, { id: "t2" }, { id: "t3" }];
  const prepared = { snapshot: { credential_id: null, credential_provider: null, agent_cli: "pi", pi_provider: null,
    model: null, upstream_model: null } };
  const preflighted = await runPlanPreflight<{ owner: Record<string, unknown>; prepared: typeof prepared; idx: number }>(makeDb("pre"), {
    eventId: "ev-1", jobId: "owner-1", canvasId: "c1", projectId: "p1", planJobId: "owner-1",
    objectiveId: "obj-1", objectiveRevision: "1", tasks, canvas: canvasRow,
    prepareTask: async (i) => {
      events.push(`prepare:${i}`);
      return { entry: { owner: { stale: true }, prepared, idx: i }, runtimeImageVersionId: imgId };
    },
  });
  assert.ok(preflighted);
  // Stamp must be captured strictly before preparing any task.
  assert.deepEqual(events, ["pre:owner", "pre:watermark", "prepare:0", "prepare:1", "prepare:2"]);

  // Fresh hit: 0 tx-local prepareTask calls, locked owner replaces preflight owner.
  const lockedOwner = { ...ownerRow, locked: true };
  let txPrepares = 0;
  const txDb = (async (strings: TemplateStringsArray) => {
    const query = strings.join(" ");
    if (query.includes("AS config_watermark")) return [{ ...state }];
    if (query.includes("project_knowledge_")) return [];
    if (query.includes("FROM jobs")) return [lockedOwner];
    throw new Error(`Unexpected tx query: ${query}`);
  }) as never;
  const prepareTask = async (i: number) => { txPrepares += 1; return { owner: lockedOwner, prepared, idx: i + 100 }; };
  const resolved = await resolvePreparedPlanTasks(txDb, {
    eventId: "ev-1", jobId: "owner-1", canvasId: "c1", projectId: "p1", planJobId: "owner-1",
    objectiveId: "obj-1", objectiveRevision: "1", tasks, canvas: canvasRow,
    preflightedPlan: preflighted, prepareTask,
  });
  assert.equal(txPrepares, 0);
  assert.equal(resolved.get("t1")?.owner, lockedOwner);
  assert.equal(resolved.get("t3")?.idx, 2);

  // Every drift dimension invalidates reuse and falls back to tx-local prepare.
  assert.equal(await isPreflightedPlanFresh(txDb, preflighted, {
    eventId: "ev-1", jobId: "owner-1", canvasId: "c1", projectId: "p1", planJobId: "owner-1",
    objectiveId: "obj-1", objectiveRevision: "1", taskIds: ["t1", "t2", "t3"],
    canvas: { ...canvasRow, change_revision: "4" }, owner: lockedOwner,
  }), false);
  assert.equal(await isPreflightedPlanFresh(txDb, preflighted, {
    eventId: "ev-1", jobId: "owner-1", canvasId: "c1", projectId: "p1", planJobId: "owner-1",
    objectiveId: "obj-1", objectiveRevision: "1", taskIds: ["t1", "t2", "t4"],
    canvas: canvasRow, owner: lockedOwner,
  }), false);

  state.config_watermark = "bbb";
  assert.equal(await isPreflightedPlanFresh(txDb, preflighted, { ...preflighted, canvas: canvasRow, owner: lockedOwner }), false);
  state.config_watermark = "aaa";
  state.trusted_selected_count = 0;
  const fallback = await resolvePreparedPlanTasks(txDb, {
    eventId: "ev-1", jobId: "owner-1", canvasId: "c1", projectId: "p1", planJobId: "owner-1",
    objectiveId: "obj-1", objectiveRevision: "1", tasks, canvas: canvasRow,
    preflightedPlan: preflighted, prepareTask,
  });
  assert.equal(txPrepares, 3);
  assert.equal(fallback.get("t1")?.idx, 100);
});
