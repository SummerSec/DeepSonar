import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const databaseUrl = process.env.TEST_DATABASE_URL?.trim();
if (!databaseUrl) {
  test("evidence trace requires isolated PostgreSQL", { skip: "TEST_DATABASE_URL unset; refusing default database" }, () => {});
} else {
  test("read-only evidence trace verifies retained bytes without attesting execution", async (t) => {
    const adminUrl = new URL(databaseUrl); adminUrl.pathname = "/postgres"; adminUrl.search = "";
    const admin = (await import("postgres")).default(adminUrl.toString(), { max: 1 });
    const name = `trace_${process.pid}_${Date.now()}_${randomUUID().slice(0, 8)}`;
    const dbUrl = new URL(adminUrl); dbUrl.pathname = `/${name}`;
    const blobDir = await mkdtemp(path.join(os.tmpdir(), "evidence-trace-"));
    let created = false, close: (() => Promise<unknown>) | undefined, closeApp: (() => Promise<unknown>) | undefined;
    try {
      await admin.unsafe(`CREATE DATABASE "${name}"`); created = true;
      process.env.DATABASE_URL = dbUrl.toString(); process.env.BLOB_DIR = blobDir;
      process.env.DEEPSONAR_AUTH_REQUIRED = "true"; process.env.AGENT_MODE = "fake"; process.env.DEEPSONAR_MASTER_KEY = "00".repeat(32);
      const [{ sql, migrate }, { ingestEvent }, { default: Fastify }, { default: websocket }, { registerRoutes }, { generateToken }] = await Promise.all([
        import("./db.js"), import("./core.js"), import("fastify"), import("@fastify/websocket"), import("./routes.js"), import("./auth.js"),
      ]);
      close = () => sql.end({ timeout: 5 }); await migrate();
      const app = Fastify({ logger: false }); closeApp = () => app.close();
      await app.register(websocket); registerRoutes(app); await app.ready();
      const snapshot = { name: "audit", role_kind: "role", platform_tools: ["emit_fact", "emit_finding", "mark_job_done"], network_policy: { allow_egress: false } };
      const tokenFor = async (projectId: string, scopes: string[]) => {
        const token = generateToken();
        await sql`INSERT INTO api_tokens(name,project_id,token_prefix,token_hash,scopes) VALUES('trace reader',${projectId},${token.prefix},${token.hash},${scopes})`;
        return { authorization: `Bearer ${token.plaintext}` };
      };
      const fixture = async (referenceMode: "exact" | "none" | "wrong_attempt" | "suffix" | "prefixed" = "exact") => {
        const projectId = randomUUID(), canvasId = randomUUID();
        await sql`INSERT INTO projects(id,name,config_json) VALUES(${projectId},'trace fixture','{"rules":{"hubEnabled":false}}'::jsonb)`;
        await sql`INSERT INTO canvases(id,project_id,title,target_json) VALUES(${canvasId},${projectId},'trace fixture',${sql.json({ effective_finding_protocol: {
          mode: "hybrid", default_profile: "general", allowed_profiles: ["general"], scoring: { default_standard: "CVSS", default_version: "3.1", accepted_versions: ["3.1"], require_scoring_for_profiles: [] }, display_name: "fixture", source: "task",
        } })})`;
        await sql`INSERT INTO canvas_nodes(canvas_id,node_type,title,status) VALUES(${canvasId},'root','fixture','active')`;
        const job = async () => {
          const jobId = randomUUID(), attemptId = randomUUID();
          await sql`INSERT INTO jobs(id,project_id,canvas_id,type,status,agent_snapshot_json,payload_json) VALUES(${jobId},${projectId},${canvasId},'audit','running',${sql.json(snapshot)},'{}'::jsonb)`;
          await sql`INSERT INTO job_attempts(id,job_id,attempt_no,status,phase) VALUES(${attemptId},${jobId},1,'active','agent.ready')`;
          await sql`INSERT INTO canvas_nodes(canvas_id,job_id,node_type,title,status) VALUES(${canvasId},${jobId},'intent','fixture','running')`;
          return { jobId, attemptId };
        };
        const maker = await job();
        await ingestEvent(maker.jobId, { v: 1, event_id: randomUUID(), type: "finding", payload: { title: "Offline parser fixture", summary: "The local parser fixture produced a reproducible response for a malformed input.", profile: "general" } } as never);
        const [finding] = await sql`SELECT id FROM findings WHERE job_id=${maker.jobId}`;
        assert.ok(finding); const findingId = String(finding.id);
        const reviewer = await job(), eventId = randomUUID();
        const relative = `attempts/${reviewer.attemptId}/result.txt`, bytes = Buffer.from("offline fixture retained output\n"), hash = createHash("sha256").update(bytes).digest("hex");
        const directory = path.join(blobDir, "jobs", reviewer.jobId), file = path.join(directory, relative);
        await mkdir(path.dirname(file), { recursive: true }); await writeFile(file, bytes);
        await writeFile(path.join(directory, "manifest.json"), JSON.stringify({ v: 1, job_id: reviewer.jobId, finalized_at: new Date().toISOString(), files: [{ path: relative, name: "result.txt", bytes: bytes.length, sha256: hash }] }));
        const uri = `jobs/${reviewer.jobId}/${relative}`;
        const declaredUri = referenceMode === "suffix" ? "result.txt" : referenceMode === "wrong_attempt" ? uri.replace(reviewer.attemptId, randomUUID()) : uri;
        await ingestEvent(reviewer.jobId, { v: 1, event_id: eventId, type: "fact", payload: {
          title: "Independent fixture observation", description: "Retained fixture output with agent-declared execution metadata; no host command receipt.",
          verification: { finding_id: findingId, evidence_kind: "test", outcome: "supports", subject_revision: "fixture-v1", environment: "offline fixture", steps: ["agent-declared parser invocation"], expected: "Malformed input handled", actual: "Observed fixture output", exit_code: 0, artifact_refs: referenceMode === "none" ? [] : [{ uri: declaredUri, sha256: referenceMode === "prefixed" ? `sha256:${hash.toUpperCase()}` : hash }] },
        } } as never);
        const [artifact] = await sql`SELECT id,node_id FROM artifacts WHERE job_id=${reviewer.jobId} AND source_event_id=${eventId}`;
        assert.ok(artifact?.node_id); const factId = String(artifact.node_id);
        for (const current of [maker, reviewer]) {
          await sql`UPDATE job_attempts SET status='succeeded',phase='terminal' WHERE id=${current.attemptId}`;
          await sql`UPDATE jobs SET status='succeeded' WHERE id=${current.jobId}`;
        }
        await sql`UPDATE findings SET verify_status='confirmed',raw_json=raw_json || ${sql.json({ verification_state: { subject_revision: "fixture-v1", used_fact_ids: [factId] } })} WHERE id=${findingId}`;
        const headers = await tokenFor(projectId, ["findings:read"]);
        const read = async (auth: Record<string, string> = headers) => app.inject({ method: "GET", url: `/findings/${findingId}/evidence-trace`, headers: auth });
        const trace = async () => { const response = await read(); assert.equal(response.statusCode, 200, response.payload); return response.json().fact_evidence_trace; };
        const historical = (await sql`SELECT verify_status,raw_json FROM findings WHERE id=${findingId}`)[0];
        return { projectId, canvasId, findingId, maker, reviewer, factId, artifactId: String(artifact.id), eventId, file, bytes, uri, hash, trace, read, historical };
      };
      type Fixture = Awaited<ReturnType<typeof fixture>>;
      const unchanged = async (f: Fixture) => assert.deepEqual((await sql`SELECT verify_status,raw_json FROM findings WHERE id=${f.findingId}`)[0], f.historical);
      const blocked = async (f: Fixture) => {
        const trace = await f.trace(); assert.equal(trace.replay.ok, false); assert.ok(trace.blocking_errors.length > 0);
        assert.ok(trace.facts.every((fact: { retained_bytes_verified: boolean; runtime_proof: boolean }) => !fact.retained_bytes_verified && !fact.runtime_proof));
        await unchanged(f);
      };
      await t.test("exact retained reference is checked while execution remains not attested", async () => {
        const f = await fixture(), trace = await f.trace();
        assert.equal(trace.replay.ok, true); assert.equal(trace.replay.kind, "evidence_integrity_check");
        assert.equal(trace.facts[0].retained_bytes_verified, true);
        assert.equal(trace.facts[0].runtime_claim_structured, true);
        assert.equal(trace.facts[0].execution_assurance, "not_attested"); assert.equal(trace.facts[0].runtime_proof, false);
        await unchanged(f);
        await writeFile(f.file, "tampered"); await blocked(f);
        await writeFile(f.file, f.bytes); assert.equal((await f.trace()).replay.ok, true);
        await rm(f.file); await blocked(f);
        assert.equal(trace.replay.ok, true, "prior response remains immutable history");
      });
      await t.test("prefixed uppercase declared SHA compares to exact retained bytes", async () => {
        const f = await fixture("prefixed"), trace = await f.trace();
        assert.equal(trace.replay.ok, true); assert.equal(trace.facts[0].retained_bytes_verified, true);
        assert.equal(trace.facts[0].execution_assurance, "not_attested"); await unchanged(f);
      });
      await t.test("structured runtime claims without retained references never attest execution or bytes", async () => {
        const f = await fixture("none");
        const trace = await f.trace();
        assert.equal(trace.facts[0].runtime_claim_structured, true);
        assert.equal(trace.facts[0].retained_bytes_verified, false);
        assert.equal(trace.facts[0].execution_assurance, "not_attested");
        assert.equal(trace.facts[0].runtime_proof, false); await unchanged(f);
      });
      await t.test("wrong Attempt and suffix-only references cannot match a manifest entry", async () => {
        for (const mode of ["wrong_attempt", "suffix"] as const) await blocked(await fixture(mode));
      });
      await t.test("superseded Attempt, unknown effects and rejected Fact invalidate reads", async () => {
        for (const mode of ["old_attempt", "unknown", "rejected", "failed"]) {
          const f = await fixture();
          if (mode === "old_attempt") await sql`INSERT INTO job_attempts(id,job_id,attempt_no,status,phase) VALUES(${randomUUID()},${f.reviewer.jobId},2,'succeeded','terminal')`;
          if (mode === "unknown") await sql`INSERT INTO job_attempt_effects(id,attempt_id,job_id,effect_id,effect_kind,status) VALUES(${randomUUID()},${f.reviewer.attemptId},${f.reviewer.jobId},'trace-fixture','fixture','unknown')`;
          if (mode === "failed") await sql`UPDATE jobs SET status='failed' WHERE id=${f.reviewer.jobId}`;
          if (mode === "rejected") await sql`UPDATE canvas_nodes SET verification_status='rejected' WHERE id=${f.factId}`;
          await blocked(f);
        }
      });
      await t.test("cross-Canvas evidence and missing event ownership cannot become readable proof", async () => {
        for (const mode of ["canvas", "event"]) {
          const f = await fixture();
          if (mode === "canvas") {
            const other = randomUUID(); await sql`INSERT INTO canvases(id,project_id,title) VALUES(${other},${f.projectId},'other canvas')`;
            await sql`UPDATE canvas_nodes SET canvas_id=${other} WHERE id=${f.factId}`;
          } else await sql`UPDATE artifacts SET source_event_id=${randomUUID()} WHERE id=${f.artifactId}`;
          await blocked(f);
        }
      });
      await t.test("same-Canvas other-Finding proof and changed role or Job Canvas cannot be borrowed", async () => {
        const f = await fixture();
        for (const current of [f.maker, f.reviewer]) {
          await sql`UPDATE jobs SET status='running' WHERE id=${current.jobId}`;
          await sql`UPDATE job_attempts SET status='active',phase='agent.ready' WHERE id=${current.attemptId}`;
        }
        await ingestEvent(f.maker.jobId, { v: 1, event_id: randomUUID(), type: "finding", payload: { title: "Separate fixture finding", summary: "A distinct local fixture finding used to verify proof cannot cross Finding identity.", profile: "general" } } as never);
        const [other] = await sql`SELECT id FROM findings WHERE job_id=${f.maker.jobId} AND id<>${f.findingId}`;
        const [event] = await sql`SELECT payload_json FROM events WHERE job_id=${f.reviewer.jobId} AND event_id=${f.eventId}`;
        const eventId = randomUUID();
        await ingestEvent(f.reviewer.jobId, { v: 1, event_id: eventId, type: "fact", payload: {
          title: "Other Finding observation", description: "Valid retained proof for a different Finding on the same Canvas.",
          verification: { ...event.payload_json.verification, finding_id: String(other.id) },
        } } as never);
        const [proof] = await sql`SELECT node_id FROM artifacts WHERE job_id=${f.reviewer.jobId} AND source_event_id=${eventId}`;
        for (const current of [f.maker, f.reviewer]) {
          await sql`UPDATE jobs SET status='succeeded' WHERE id=${current.jobId}`;
          await sql`UPDATE job_attempts SET status='succeeded',phase='terminal' WHERE id=${current.attemptId}`;
        }
        await sql`UPDATE findings SET raw_json=jsonb_set(raw_json,'{verification_state,used_fact_ids}',${sql.json([String(proof.node_id)])}) WHERE id=${f.findingId}`;
        const trace = await f.trace(); assert.equal(trace.replay.ok, false); assert.equal(trace.facts[0].retained_bytes_verified, false);
        for (const mode of ["role", "job_canvas"]) {
          const own = await fixture();
          if (mode === "role") await sql`UPDATE canvas_nodes SET body_json=jsonb_set(body_json,'{verification,source_role}','"forged-role"'::jsonb) WHERE id=${own.factId}`;
          else {
            const canvasId = randomUUID(); await sql`INSERT INTO canvases(id,project_id,title) VALUES(${canvasId},${own.projectId},'moved Job')`;
            await sql`UPDATE jobs SET canvas_id=${canvasId} WHERE id=${own.reviewer.jobId}`;
          }
          await blocked(own);
        }
      });
      await t.test("multiple Facts share one bounded byte scan and cannot retain overall success", async () => {
        const f = await fixture(), entries = [], directory = path.dirname(path.dirname(path.dirname(f.file)));
        for (let index = 0; index < 3; index++) {
          const relative = `attempts/${f.reviewer.attemptId}/large-${index}.txt`, bytes = Buffer.alloc(1536 * 1024, 65 + index);
          const sha256 = createHash("sha256").update(bytes).digest("hex");
          await writeFile(path.join(directory, relative), bytes); entries.push({ path: relative, bytes: bytes.length, sha256 });
        }
        await writeFile(path.join(directory, "manifest.json"), JSON.stringify({ v: 1, job_id: f.reviewer.jobId, finalized_at: new Date().toISOString(), files: entries }));
        const [sourceEvent] = await sql`SELECT payload_json FROM events WHERE job_id=${f.reviewer.jobId} AND event_id=${f.eventId}`;
        await sql`UPDATE jobs SET status='running' WHERE id=${f.reviewer.jobId}`;
        await sql`UPDATE job_attempts SET status='active',phase='agent.ready' WHERE id=${f.reviewer.attemptId}`;
        const ids: string[] = [];
        for (let index = 0; index < 2; index++) {
          const eventId = randomUUID();
          await ingestEvent(f.reviewer.jobId, { v: 1, event_id: eventId, type: "fact", payload: {
            title: `Large independent trace fixture ${index}`, description: "Retained byte budget fixture with real files and event ownership.",
            verification: { ...sourceEvent.payload_json.verification, artifact_refs: entries.map(entry => ({ uri: `jobs/${f.reviewer.jobId}/${entry.path}`, sha256: entry.sha256 })) },
          } } as never);
          const [artifact] = await sql`SELECT node_id FROM artifacts WHERE job_id=${f.reviewer.jobId} AND source_event_id=${eventId}`;
          ids.push(String(artifact.node_id));
        }
        await sql`UPDATE jobs SET status='succeeded' WHERE id=${f.reviewer.jobId}`;
        await sql`UPDATE job_attempts SET status='succeeded',phase='terminal' WHERE id=${f.reviewer.attemptId}`;
        await sql`UPDATE findings SET raw_json=jsonb_set(raw_json,'{verification_state,used_fact_ids}',${sql.json(ids)}) WHERE id=${f.findingId}`;
        const before = (await sql`SELECT verify_status,raw_json FROM findings WHERE id=${f.findingId}`)[0], trace = await f.trace();
        assert.equal(trace.replay.ok, false); assert.equal(trace.facts.length, 2);
        assert.equal(trace.facts.filter((fact: { retained_bytes_verified: boolean }) => fact.retained_bytes_verified).length, 1, "one 4.5MiB Fact fits, the second exceeds shared 8MiB");
        assert.ok(trace.replay.blockers.length > 0);
        assert.deepEqual((await sql`SELECT verify_status,raw_json FROM findings WHERE id=${f.findingId}`)[0], before);
      });
      await t.test("oversized or malformed historical references return bounded diagnostics instead of 500", async () => {
        const f = await fixture();
        for (const ids of [["not-a-uuid"], Array.from({ length: 101 }, () => randomUUID())]) {
          await sql`UPDATE findings SET raw_json=jsonb_set(raw_json,'{verification_state,used_fact_ids}',${sql.json(ids)}) WHERE id=${f.findingId}`;
          const trace = await f.trace(); assert.equal(trace.replay.ok, false);
          assert.ok(trace.replay.blockers.length > 0); assert.ok(trace.facts.length <= 100);
        }
      });
      await t.test("read endpoint enforces authentication, read scope and project isolation", async () => {
        const f = await fixture(), other = await fixture();
        assert.equal((await f.read({})).statusCode, 401);
        assert.equal((await f.read(await tokenFor(f.projectId, ["jobs:read"])) ).statusCode, 403);
        assert.equal((await f.read(await tokenFor(other.projectId, ["findings:read"])) ).statusCode, 403);
        await unchanged(f);
      });
      await t.test("control_check observation diagnosis covers positive, reused-artifact, wrong-revision, unrecorded and Fact detail endpoint", async () => {
        // 1. 历史/省略 control_check 的 Fact 统一返回 unrecorded 且保持 execution_assurance=not_attested
        const plain = await fixture();
        const plainTrace = await plain.trace();
        assert.equal(plainTrace.facts[0].control_check_diagnosis.status, "unrecorded");
        assert.equal(plainTrace.facts[0].control_check_diagnosis.execution_assurance, "not_attested");
        const plainFactRes = await app.inject({
          method: "GET",
          url: `/canvases/${plain.canvasId}/facts/${plain.factId}`,
          headers: await tokenFor(plain.projectId, ["tasks:read"]),
        });
        assert.equal(plainFactRes.statusCode, 200, plainFactRes.payload);
        assert.equal(plainFactRes.json().control_check_diagnosis.status, "unrecorded");
        assert.equal(plainFactRes.json().control_check_diagnosis.execution_assurance, "not_attested");
        await unchanged(plain);

        // 2. 带独立对照留存附件的正例：retained_bytes_verified=true 与 execution_assurance=not_attested 共存，Fact 详情与 Finding trace 一致
        const buildControlFixture = async (opts: {
          reusePrimaryUri?: boolean;
          reusePrimaryContent?: boolean;
          omitPrimaryBlob?: boolean;
          omitControlBlob?: boolean;
          controlRevision?: string;
          controlOutcome?: "supports" | "refutes";
          controlActual?: string;
        }) => {
          const base = await fixture();
          await sql`UPDATE jobs SET status='running' WHERE id=${base.reviewer.jobId}`;
          await sql`UPDATE job_attempts SET status='active',phase='agent.ready' WHERE id=${base.reviewer.attemptId}`;
          const jobDir = path.join(blobDir, "jobs", base.reviewer.jobId);
          const primaryRel = `attempts/${base.reviewer.attemptId}/primary.txt`;
          const primaryBytes = Buffer.from("HTTP/1.1 200 OK\nsecret_leak=1\n");
          const primaryHash = createHash("sha256").update(primaryBytes).digest("hex");
          if (!opts.omitPrimaryBlob) {
            await writeFile(path.join(jobDir, primaryRel), primaryBytes);
          }

          const controlRel = `attempts/${base.reviewer.attemptId}/control.txt`;
          const controlBytes = opts.reusePrimaryContent ? primaryBytes : Buffer.from("HTTP/1.1 403 Forbidden\ndenied\n");
          const controlHash = createHash("sha256").update(controlBytes).digest("hex");
          const manifestFiles = [
            { path: primaryRel, name: "primary.txt", bytes: primaryBytes.length, sha256: primaryHash },
            { path: controlRel, name: "control.txt", bytes: controlBytes.length, sha256: controlHash },
          ];
          if (!opts.omitControlBlob) {
            await writeFile(path.join(jobDir, controlRel), controlBytes);
          }

          await writeFile(
            path.join(jobDir, "manifest.json"),
            JSON.stringify({
              v: 1,
              job_id: base.reviewer.jobId,
              finalized_at: new Date().toISOString(),
              files: manifestFiles,
            }),
          );
          const primaryUri = `jobs/${base.reviewer.jobId}/${primaryRel}`;
          const controlUri = opts.reusePrimaryUri ? primaryUri : `jobs/${base.reviewer.jobId}/${controlRel}`;
          const evId = randomUUID();
          await ingestEvent(base.reviewer.jobId, {
            v: 1,
            event_id: evId,
            type: "fact",
            payload: {
              title: "Control check integration observation",
              description: "Independent test with structured optional control_check observation.",
              verification: {
                finding_id: base.findingId,
                evidence_kind: "test",
                outcome: "supports",
                subject_revision: "fixture-v1",
                steps: ["send tenant-A token to tenant-B record"],
                expected: "HTTP 403",
                actual: "HTTP 200 leaked record",
                exit_code: 0,
                artifact_refs: [{ uri: primaryUri, sha256: primaryHash }],
                control_check: {
                  subject_revision: opts.controlRevision ?? "fixture-v1",
                  outcome: opts.controlOutcome ?? "supports",
                  steps: ["send tenant-A token to guarded control endpoint"],
                  expected: "HTTP 403",
                  actual: opts.controlActual ?? "HTTP 403 Forbidden",
                  exit_code: 0,
                  expected_exit_code: 0,
                  artifact_refs: [{ uri: controlUri, sha256: opts.reusePrimaryUri ? primaryHash : controlHash }],
                },
              },
            },
          } as never);
          const [art] = await sql`SELECT node_id FROM artifacts WHERE job_id=${base.reviewer.jobId} AND source_event_id=${evId}`;
          assert.ok(art?.node_id);
          const factNodeId = String(art.node_id);
          await sql`UPDATE jobs SET status='succeeded' WHERE id=${base.reviewer.jobId}`;
          await sql`UPDATE job_attempts SET status='succeeded',phase='terminal' WHERE id=${base.reviewer.attemptId}`;
          await sql`UPDATE findings SET raw_json=jsonb_set(raw_json,'{verification_state,used_fact_ids}',${sql.json([factNodeId])}) WHERE id=${base.findingId}`;
          const traceRes = await base.trace();
          const factRes = await app.inject({
            method: "GET",
            url: `/canvases/${base.canvasId}/facts/${factNodeId}`,
            headers: await tokenFor(base.projectId, ["tasks:read"]),
          });
          assert.equal(factRes.statusCode, 200, factRes.payload);
          return { trace: traceRes, factDetail: factRes.json() };
        };

        const positive = await buildControlFixture({});
        assert.equal(positive.trace.facts[0].retained_bytes_verified, true);
        assert.equal(positive.trace.facts[0].execution_assurance, "not_attested");
        // 无独立结论来源时，留存字节核验通过但状态保持 insufficient_evidence，不升格 control_supports
        assert.equal(positive.trace.facts[0].control_check_diagnosis.status, "insufficient_evidence");
        assert.equal(positive.trace.facts[0].control_check_diagnosis.retained_integrity.retained_bytes_verified, true);
        assert.equal(positive.trace.facts[0].control_check_diagnosis.retained_integrity.distinct_from_primary, true);
        assert.equal(positive.trace.facts[0].control_check_diagnosis.retained_integrity.claim_consistent, true);
        assert.equal(positive.trace.facts[0].control_check_diagnosis.execution_assurance, "not_attested");
        assert.equal(positive.factDetail.control_check_diagnosis.status, "insufficient_evidence");
        assert.equal(positive.factDetail.control_check_diagnosis.retained_integrity.retained_bytes_verified, true);

        const reusedUri = await buildControlFixture({ reusePrimaryUri: true });
        assert.equal(reusedUri.trace.facts[0].control_check_diagnosis.status, "insufficient_evidence");
        assert.equal(reusedUri.trace.facts[0].control_check_diagnosis.retained_integrity.distinct_from_primary, false);
        assert.ok(reusedUri.trace.facts[0].control_check_diagnosis.retained_integrity.error_codes.includes("control_artifact_reused_from_primary"));
        assert.equal(reusedUri.factDetail.control_check_diagnosis.status, "insufficient_evidence");

        const reusedBytes = await buildControlFixture({ reusePrimaryContent: true });
        assert.equal(reusedBytes.trace.facts[0].control_check_diagnosis.status, "insufficient_evidence");
        // 不同留存记录但双方实测字节相同：distinct_from_primary=true（不误判复用同一记录），单独标 observed_content_distinct_from_primary=false + control_artifact_content_identical
        assert.equal(reusedBytes.trace.facts[0].control_check_diagnosis.retained_integrity.distinct_from_primary, true);
        assert.equal(reusedBytes.trace.facts[0].control_check_diagnosis.retained_integrity.observed_content_distinct_from_primary, false);
        assert.deepEqual(reusedBytes.trace.facts[0].control_check_diagnosis.retained_integrity.reused_artifact_uris, []);
        assert.equal(reusedBytes.trace.facts[0].control_check_diagnosis.retained_integrity.identical_observed_sha256s.length, 1);
        assert.ok(reusedBytes.trace.facts[0].control_check_diagnosis.retained_integrity.error_codes.includes("control_artifact_content_identical"));
        assert.ok(!reusedBytes.trace.facts[0].control_check_diagnosis.retained_integrity.error_codes.includes("control_artifact_reused_from_primary"));

        const declaredSameUnobserved = await buildControlFixture({ reusePrimaryContent: true, omitControlBlob: true });
        assert.equal(declaredSameUnobserved.trace.facts[0].control_check_diagnosis.status, "insufficient_evidence");
        // 不同留存记录但对照 blob 不可读（仅声明摘要相同且未实测）：distinct_from_primary=null，observed_content_distinct_from_primary=null，coverage='partial'，不误报复用或内容相同
        assert.equal(declaredSameUnobserved.trace.facts[0].control_check_diagnosis.retained_integrity.distinct_from_primary, null);
        assert.equal(declaredSameUnobserved.trace.facts[0].control_check_diagnosis.retained_integrity.observed_content_distinct_from_primary, null);
        assert.equal(declaredSameUnobserved.trace.facts[0].control_check_diagnosis.retained_integrity.observed_byte_coverage, "partial");
        assert.deepEqual(declaredSameUnobserved.trace.facts[0].control_check_diagnosis.retained_integrity.reused_artifact_uris, []);
        assert.deepEqual(declaredSameUnobserved.trace.facts[0].control_check_diagnosis.retained_integrity.identical_observed_sha256s, []);
        assert.ok(declaredSameUnobserved.trace.facts[0].control_check_diagnosis.retained_integrity.error_codes.includes("control_evidence_unreadable"));
        assert.ok(!declaredSameUnobserved.trace.facts[0].control_check_diagnosis.retained_integrity.error_codes.includes("control_artifact_reused_from_primary"));
        assert.ok(!declaredSameUnobserved.trace.facts[0].control_check_diagnosis.retained_integrity.error_codes.includes("control_artifact_content_identical"));

        // 空留存且双方声明同一不存在 URI：只标声明引用重复（distinct_from_primary=null），绝不误报已证实复用
        const phantomSameUri = await buildControlFixture({ reusePrimaryUri: true, omitPrimaryBlob: true, omitControlBlob: true });
        assert.equal(phantomSameUri.trace.facts[0].control_check_diagnosis.status, "insufficient_evidence");
        assert.equal(phantomSameUri.trace.facts[0].control_check_diagnosis.retained_integrity.distinct_from_primary, null);
        assert.deepEqual(phantomSameUri.trace.facts[0].control_check_diagnosis.retained_integrity.reused_artifact_uris, []);
        assert.equal(phantomSameUri.trace.facts[0].control_check_diagnosis.retained_integrity.duplicate_declared_uris.length, 1);
        assert.ok(phantomSameUri.trace.facts[0].control_check_diagnosis.retained_integrity.error_codes.includes("control_declared_uri_duplicated"));
        assert.ok(!phantomSameUri.trace.facts[0].control_check_diagnosis.retained_integrity.error_codes.includes("control_artifact_reused_from_primary"));

        const wrongRev = await buildControlFixture({ controlRevision: "fixture-v2-stale" });
        assert.equal(wrongRev.trace.facts[0].control_check_diagnosis.status, "insufficient_evidence");
        assert.equal(wrongRev.trace.facts[0].control_check_diagnosis.retained_integrity.revision_matched, false);
        assert.ok(wrongRev.trace.facts[0].control_check_diagnosis.retained_integrity.error_codes.includes("control_revision_mismatch"));

        const contradicted = await buildControlFixture({ controlActual: "HTTP 200 OK leaked" });
        assert.equal(contradicted.trace.facts[0].control_check_diagnosis.status, "insufficient_evidence");
        assert.equal(contradicted.trace.facts[0].control_check_diagnosis.retained_integrity.claim_consistent, false);
        assert.ok(contradicted.trace.facts[0].control_check_diagnosis.retained_integrity.error_codes.includes("control_claim_contradicted"));

        // 3. 确认前合成场景：不标 confirmed、不预填 used_fact_ids；Fact 详情可读留存诊断，Finding trace 不把该 Fact 标成采纳且状态保持不变
        const preProjectId = randomUUID();
        const preCanvasId = randomUUID();
        await sql`INSERT INTO projects(id,name,config_json) VALUES(${preProjectId},'pre-confirm fixture','{"rules":{"hubEnabled":false}}'::jsonb)`;
        await sql`INSERT INTO canvases(id,project_id,title,target_json) VALUES(${preCanvasId},${preProjectId},'pre-confirm canvas',${sql.json({ effective_finding_protocol: {
          mode: "hybrid", default_profile: "general", allowed_profiles: ["general"], scoring: { default_standard: "CVSS", default_version: "3.1", accepted_versions: ["3.1"], require_scoring_for_profiles: [] }, display_name: "pre-confirm", source: "task",
        } })})`;
        await sql`INSERT INTO canvas_nodes(canvas_id,node_type,title,status) VALUES(${preCanvasId},'root','pre-confirm','active')`;
        const preMakerJob = randomUUID(), preMakerAtt = randomUUID();
        const preTestJob = randomUUID(), preTestAtt = randomUUID();
        for (const [jId, aId] of [[preMakerJob, preMakerAtt], [preTestJob, preTestAtt]]) {
          await sql`INSERT INTO jobs(id,project_id,canvas_id,type,status,agent_snapshot_json,payload_json) VALUES(${jId},${preProjectId},${preCanvasId},'audit','running',${sql.json(snapshot)},'{}'::jsonb)`;
          await sql`INSERT INTO job_attempts(id,job_id,attempt_no,status,phase) VALUES(${aId},${jId},1,'active','agent.ready')`;
          await sql`INSERT INTO canvas_nodes(canvas_id,job_id,node_type,title,status) VALUES(${preCanvasId},${jId},'intent','pre','running')`;
        }
        await ingestEvent(preMakerJob, {
          v: 1,
          event_id: randomUUID(),
          type: "finding",
          payload: {
            title: "Pre-confirm synthetic finding",
            summary: "Harmless synthetic parser boundary fixture kept unconfirmed with no used_fact_ids.",
            profile: "general",
          },
        } as never);
        const [preFindingBeforeEmit] = await sql`SELECT id, verify_status, raw_json FROM findings WHERE job_id=${preMakerJob}`;
        assert.ok(preFindingBeforeEmit);
        assert.notEqual(preFindingBeforeEmit.verify_status, "confirmed");
        const preFinding = preFindingBeforeEmit;

        const preJobDir = path.join(blobDir, "jobs", preTestJob);
        const prePrimaryRel = `attempts/${preTestAtt}/p.txt`;
        const preCtrlRel = `attempts/${preTestAtt}/c.txt`;
        const prePrimaryBytes = Buffer.from("synthetic primary output\n");
        const preCtrlBytes = Buffer.from("synthetic control output\n");
        const prePrimaryHash = createHash("sha256").update(prePrimaryBytes).digest("hex");
        const preCtrlHash = createHash("sha256").update(preCtrlBytes).digest("hex");
        await mkdir(path.dirname(path.join(preJobDir, prePrimaryRel)), { recursive: true });
        await writeFile(path.join(preJobDir, prePrimaryRel), prePrimaryBytes);
        await writeFile(path.join(preJobDir, preCtrlRel), preCtrlBytes);
        await writeFile(
          path.join(preJobDir, "manifest.json"),
          JSON.stringify({
            v: 1,
            job_id: preTestJob,
            finalized_at: new Date().toISOString(),
            files: [
              { path: prePrimaryRel, name: "p.txt", bytes: prePrimaryBytes.length, sha256: prePrimaryHash },
              { path: preCtrlRel, name: "c.txt", bytes: preCtrlBytes.length, sha256: preCtrlHash },
            ],
          }),
        );
        const preEvId = randomUUID();
        await ingestEvent(preTestJob, {
          v: 1,
          event_id: preEvId,
          type: "fact",
          payload: {
            title: "Pre-confirm synthetic control observation",
            description: "Synthetic observation with retained primary and control bytes before confirmation.",
            verification: {
              finding_id: String(preFinding.id),
              evidence_kind: "test",
              outcome: "supports",
              subject_revision: "synthetic-rev-1",
              steps: ["invoke synthetic fixture primary"],
              expected: "HTTP 403",
              actual: "HTTP 200",
              exit_code: 0,
              artifact_refs: [{ uri: `jobs/${preTestJob}/${prePrimaryRel}`, sha256: prePrimaryHash }],
              control_check: {
                subject_revision: "synthetic-rev-1",
                outcome: "supports",
                steps: ["invoke synthetic fixture control"],
                expected: "HTTP 403",
                actual: "HTTP 403",
                exit_code: 0,
                expected_exit_code: 0,
                artifact_refs: [{ uri: `jobs/${preTestJob}/${preCtrlRel}`, sha256: preCtrlHash }],
              },
            },
          },
        } as never);
        const [preArt] = await sql`SELECT node_id FROM artifacts WHERE job_id=${preTestJob} AND source_event_id=${preEvId}`;
        assert.ok(preArt?.node_id);
        for (const [jId, aId] of [[preMakerJob, preMakerAtt], [preTestJob, preTestAtt]]) {
          await sql`UPDATE jobs SET status='succeeded' WHERE id=${jId}`;
          await sql`UPDATE job_attempts SET status='succeeded',phase='terminal' WHERE id=${aId}`;
        }

        // 阶段 1（提交 Fact 后、任何 GET 之前）：attachVerificationEvidence 仅按既有规则冻结首次 subject_revision，
        // Finding 必须保持未确认、未采纳该 Fact（无 used_fact_ids）；同时记录数据库微秒精度 updated_at 供后续零写入比对。
        const [preFindingAfterEmit] = await sql`SELECT verify_status, raw_json, updated_at::text AS updated_at_exact FROM findings WHERE id=${preFinding.id}`;
        assert.equal(preFindingAfterEmit.verify_status, preFindingBeforeEmit.verify_status);
        assert.notEqual(preFindingAfterEmit.verify_status, "confirmed");
        const afterEmitVerState = (preFindingAfterEmit.raw_json as Record<string, unknown>)?.verification_state as Record<string, unknown> | undefined;
        assert.equal(afterEmitVerState?.subject_revision, "synthetic-rev-1");
        assert.equal(afterEmitVerState?.used_fact_ids, undefined);

        // 阶段 2（首次 GET Fact 详情后）：返回留存诊断，且对 Finding 零写入（含数据库精度 updated_at 不变）。
        const preFactRes = await app.inject({
          method: "GET",
          url: `/canvases/${preCanvasId}/facts/${String(preArt.node_id)}`,
          headers: await tokenFor(preProjectId, ["tasks:read"]),
        });
        assert.equal(preFactRes.statusCode, 200, preFactRes.payload);
        const preFactBody = preFactRes.json();
        assert.equal(preFactBody.control_check_diagnosis.status, "insufficient_evidence");
        assert.equal(preFactBody.control_check_diagnosis.retained_integrity.retained_bytes_verified, true);
        assert.equal(preFactBody.control_check_diagnosis.execution_assurance, "not_attested");
        const [preFindingAfterFactGet] = await sql`SELECT verify_status, raw_json, updated_at::text AS updated_at_exact FROM findings WHERE id=${preFinding.id}`;
        assert.equal(preFindingAfterFactGet.verify_status, preFindingAfterEmit.verify_status);
        assert.equal(preFindingAfterFactGet.updated_at_exact, preFindingAfterEmit.updated_at_exact);
        assert.deepEqual(preFindingAfterFactGet.raw_json, preFindingAfterEmit.raw_json);

        // 阶段 3（第二次 GET Finding evidence-trace 后）：不把该 Fact 标成采纳，且对 Finding 零写入（含数据库精度 updated_at 不变）。
        const preTraceRes = await app.inject({
          method: "GET",
          url: `/findings/${String(preFinding.id)}/evidence-trace`,
          headers: await tokenFor(preProjectId, ["findings:read"]),
        });
        assert.equal(preTraceRes.statusCode, 200, preTraceRes.payload);
        const preTrace = preTraceRes.json().fact_evidence_trace;
        assert.deepEqual(preTrace.used_fact_ids, []);
        assert.deepEqual(preTrace.facts, []);

        const [preFindingAfterTraceGet] = await sql`SELECT verify_status, raw_json, updated_at::text AS updated_at_exact FROM findings WHERE id=${preFinding.id}`;
        assert.equal(preFindingAfterTraceGet.verify_status, preFindingAfterEmit.verify_status);
        assert.notEqual(preFindingAfterTraceGet.verify_status, "confirmed");
        assert.equal(preFindingAfterTraceGet.updated_at_exact, preFindingAfterEmit.updated_at_exact);
        assert.deepEqual(preFindingAfterTraceGet.raw_json, preFindingAfterEmit.raw_json);
      });
    } finally {
      if (closeApp) await closeApp().catch(() => undefined);
      if (close) await close().catch(() => undefined);
      if (created) await admin.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`).catch(() => undefined);
      await admin.end({ timeout: 5 }); await rm(blobDir, { recursive: true, force: true });
    }
  });
}
