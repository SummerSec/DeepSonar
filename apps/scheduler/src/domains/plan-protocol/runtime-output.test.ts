import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { config } from "../../config.js";
import { ControlInputError } from "../../control-input.js";
import type { sql } from "../../db.js";
import {
  JobEvidenceWriter,
  PLAN_OUTPUT_FILE_MAX_BYTES,
  clearJobEvidenceSecrets,
  listSessionArtifacts,
  readEvidenceManifest,
  registerJobEvidenceSecrets,
} from "../../evidence.js";
import { acceptedCompletionSupersedesRunnerFailure, evidenceFinalizeCaptureError } from "../../executor-real.js";
import { criterionEvidenceBudget, inspectCriterionEvidence } from "./criterion-evidence.js";
import {
  assertEmitFindingHasNoPlanOutput,
  assertRuntimePlanTaskOutputsBeforeDone,
  buildPlanTaskWorkerPrompt,
  prepareRuntimePlanOutputFact,
} from "./runtime-output.js";

const JOB_ID = "11111111-1111-4111-8111-111111111111";
const ATTEMPT_ID = "22222222-2222-4222-8222-222222222222";
const OBJECTIVE_ID = "33333333-3333-4333-8333-333333333333";
const PLAN_JOB_ID = "44444444-4444-4444-8444-444444444444";
const PROJECT_ID = "55555555-5555-4555-8555-555555555555";
const CANVAS_ID = "66666666-6666-4666-8666-666666666666";
const TASK_SHA = "a".repeat(64);
const PLAN_SHA = "b".repeat(64);

function sha256(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

function makeJobPayload(expectedOutputs: string[] = ["inventory.md"]) {
  return {
    plan_context: {
      protocol: 2,
      scheduler_owned: true,
      plan_job_id: PLAN_JOB_ID,
      plan_sha256: PLAN_SHA,
      objective_id: OBJECTIVE_ID,
      objective_revision: "1",
      task_id: "t1-surface-map",
      task_sha256: TASK_SHA,
      route_revision: "1",
      dependency_outputs: [],
      dispatch_event_id: "evt-dispatch-1",
    },
    intent: {
      expected_outputs: expectedOutputs,
    },
  };
}

function makePlanOutputFact(
  uri: string,
  digest: string | undefined,
  expectedOutputs: string[] = ["inventory.md"],
) {
  return {
    title: "入口清单输出",
    description: "已完成本轮入口梳理并保留输出文件到工作区路径。",
    artifact: {
      evidence: [{
        statement: "入口清单文件",
        uri,
        ...(digest !== undefined ? { sha256: digest } : {}),
      }],
      extensions: {
        "plan.output": {
          v: 2,
          objective_id: OBJECTIVE_ID,
          objective_revision: "1",
          task_id: "t1-surface-map",
          task_sha256: TASK_SHA,
          expected_outputs: expectedOutputs,
        },
      },
    },
  };
}

function withTempBlobDir<T>(fn: (blobDir: string) => Promise<T>): Promise<T> {
  const storage = config.storage as { blobDir: string };
  const prev = storage.blobDir;
  const dir = mkdtempSync(path.join(os.tmpdir(), "ds-plan-output-"));
  storage.blobDir = dir;
  return fn(dir).finally(() => {
    storage.blobDir = prev;
    clearJobEvidenceSecrets(JOB_ID);
    rmSync(dir, { recursive: true, force: true });
  });
}

test("buildPlanTaskWorkerPrompt instructs emit_fact and rejects emit_finding artifact", () => {
  const prompt = buildPlanTaskWorkerPrompt("执行基线梳理", {
    taskId: "t1-surface-map",
    taskContext: makeJobPayload().plan_context,
    expectedOutputs: ["inventory.md"],
  });
  assert.match(prompt, /emit_fact/);
  assert.match(prompt, /NOT emit_finding/);
  assert.match(prompt, /\/workspace\//);

  assert.throws(
    () => assertEmitFindingHasNoPlanOutput({ title: "x", artifact: { extensions: { "plan.output": {} } } }),
    (error: unknown) => {
      assert.ok(error instanceof ControlInputError);
      assert.equal(error.code, "invalid_payload");
      assert.equal(error.path, "artifact");
      assert.match(error.message, /emit_fact/);
      return true;
    },
  );
  assert.doesNotThrow(() => assertEmitFindingHasNoPlanOutput({ title: "valid finding" }));
});

test("prepareRuntimePlanOutputFact retains /workspace bytes as plan_output, keeps Session Viewer clean, and passes inspectCriterionEvidence", async () => {
  await withTempBlobDir(async (blobDir) => {
    const content = Buffer.from("# surface inventory\n- /api/login\n", "utf8");
    const digest = sha256(content);
    const writer = new JobEvidenceWriter(JOB_ID, "pi", ATTEMPT_ID);
    const files = new Map<string, Buffer>([["/workspace/work/inventory.md", content]]);

    const prepared = await prepareRuntimePlanOutputFact({
      jobId: JOB_ID,
      attemptId: writer.attemptId,
      jobPayloadJson: makeJobPayload(),
      factPayload: makePlanOutputFact("/workspace/work/inventory.md", digest),
      readWorkspaceFile: async (filePath) => {
        const hit = files.get(filePath);
        if (!hit) throw new Error("ENOENT");
        return hit;
      },
      retainArtifact: (artifact) => writer.retainPlanOutputArtifact(artifact),
      blobDir,
    }) as { artifact: { evidence: Array<{ uri: string; sha256: string }> } };

    const evidenceItem = prepared.artifact.evidence[0]!;
    assert.equal(evidenceItem.uri, `attempts/${ATTEMPT_ID}/outputs/${digest}-inventory.md`);
    assert.equal(evidenceItem.sha256, digest);

    // 幂等再次留存不增加重复文件
    const second = await writer.retainPlanOutputArtifact({ name: "inventory.md", content });
    assert.equal(second.path, evidenceItem.uri);

    const finalized = await writer.finalize();
    assert.equal(finalized.manifest.capture_error, undefined);
    assert.equal(listSessionArtifacts(finalized.manifest).length, 0);
    assert.equal(finalized.manifest.files.filter((f) => f.kind === "plan_output").length, 1);

    const checked = await inspectCriterionEvidence(
      JOB_ID,
      ATTEMPT_ID,
      [{ id: "ev-1", uri: evidenceItem.uri, sha256: evidenceItem.sha256 }],
      criterionEvidenceBudget(),
      blobDir,
    );
    assert.deepEqual(checked.reasons, []);
    assert.deepEqual(checked.digests, [digest]);
  });
});

test("prepareRuntimePlanOutputFact returns repairable ControlInputError for invalid sha, path, missing file, secret, and budget without poisoning capture_error", async () => {
  await withTempBlobDir(async (blobDir) => {
    const secret = "tok_super_secret_fixture_value_999";
    registerJobEvidenceSecrets(JOB_ID, [secret]);
    const writer = new JobEvidenceWriter(JOB_ID, "pi", ATTEMPT_ID);
    const clean = Buffer.from("clean output bytes", "utf8");
    const cleanSha = sha256(clean);
    const tainted = Buffer.from(`oops ${secret}`, "utf8");
    const oversized = Buffer.alloc(PLAN_OUTPUT_FILE_MAX_BYTES + 1, 0x61);
    const files = new Map<string, Buffer>([
      ["/workspace/work/secret.md", tainted],
      ["/workspace/work/big.md", oversized],
      ["/workspace/work/ok.md", clean],
    ]);
    const readWorkspaceFile = async (filePath: string, maxBytes: number) => {
      const hit = files.get(filePath);
      if (!hit) throw new Error("ENOENT");
      if (hit.byteLength > maxBytes) throw new Error("asset_file_too_large");
      return hit;
    };

    // 占位 sha256
    await assert.rejects(
      () => prepareRuntimePlanOutputFact({
        jobId: JOB_ID, attemptId: writer.attemptId, jobPayloadJson: makeJobPayload(),
        factPayload: makePlanOutputFact("/workspace/work/ok.md", "included-in-tarball"),
        readWorkspaceFile, retainArtifact: (a) => writer.retainPlanOutputArtifact(a), blobDir,
      }),
      (err: unknown) => err instanceof ControlInputError && err.code === "invalid_payload" && err.path === "artifact.evidence.0.sha256",
    );

    // 路径越权与他 Attempt 路径
    for (const badUri of ["../etc/passwd", "/workspace/.deepsonar/token", "attempts/99999999-9999-4999-8999-999999999999/outputs/x"]) {
      await assert.rejects(
        () => prepareRuntimePlanOutputFact({
          jobId: JOB_ID, attemptId: writer.attemptId, jobPayloadJson: makeJobPayload(),
          factPayload: makePlanOutputFact(badUri, undefined),
          readWorkspaceFile, retainArtifact: (a) => writer.retainPlanOutputArtifact(a), blobDir,
        }),
        (err: unknown) => err instanceof ControlInputError && err.code === "invalid_payload",
      );
    }

    // 缺失文件
    await assert.rejects(
      () => prepareRuntimePlanOutputFact({
        jobId: JOB_ID, attemptId: writer.attemptId, jobPayloadJson: makeJobPayload(),
        factPayload: makePlanOutputFact("/workspace/work/missing.md", undefined),
        readWorkspaceFile, retainArtifact: (a) => writer.retainPlanOutputArtifact(a), blobDir,
      }),
      (err: unknown) => err instanceof ControlInputError && err.code === "invalid_payload",
    );

    // 拒绝 → 反馈 → 修正 → 接受：占位 sha256 被拒后，修正为真实 sha256 重提并成功留存
    const repairAttemptId = "22222222-2222-4222-8222-222222222223";
    const repairWriter = new JobEvidenceWriter(JOB_ID, "pi", repairAttemptId);
    const repaired = await prepareRuntimePlanOutputFact({
      jobId: JOB_ID, attemptId: repairWriter.attemptId, jobPayloadJson: makeJobPayload(),
      factPayload: makePlanOutputFact("/workspace/work/ok.md", cleanSha),
      readWorkspaceFile, retainArtifact: (a) => repairWriter.retainPlanOutputArtifact(a), blobDir,
    }) as { artifact: { evidence: Array<{ uri: string; sha256: string }> } };
    assert.equal(repaired.artifact.evidence[0]?.uri, `attempts/${repairAttemptId}/outputs/${cleanSha}-ok.md`);
    assert.equal(repaired.artifact.evidence[0]?.sha256, cleanSha);

    // 命中受保护密钥 -> 可修正拒绝，且不污染 capture_error
    await assert.rejects(
      () => prepareRuntimePlanOutputFact({
        jobId: JOB_ID, attemptId: writer.attemptId, jobPayloadJson: makeJobPayload(),
        factPayload: makePlanOutputFact("/workspace/work/secret.md", sha256(tainted)),
        readWorkspaceFile, retainArtifact: (a) => writer.retainPlanOutputArtifact(a), blobDir,
      }),
      (err: unknown) => err instanceof ControlInputError && err.code === "invalid_payload" && /凭据|令牌/.test(err.message),
    );

    // 单文件超过 2 MiB
    await assert.rejects(
      () => prepareRuntimePlanOutputFact({
        jobId: JOB_ID, attemptId: writer.attemptId, jobPayloadJson: makeJobPayload(),
        factPayload: makePlanOutputFact("/workspace/work/big.md", sha256(oversized)),
        readWorkspaceFile, retainArtifact: (a) => writer.retainPlanOutputArtifact(a), blobDir,
      }),
      (err: unknown) => err instanceof ControlInputError && err.code === "invalid_payload" && /2MiB/.test(err.message),
    );

    // Attempt 合计超过 8 MiB
    for (let i = 0; i < 4; i += 1) {
      const chunk = Buffer.alloc(PLAN_OUTPUT_FILE_MAX_BYTES, 0x62 + i);
      await writer.retainPlanOutputArtifact({ name: `chunk-${i}.bin`, content: chunk });
    }
    await assert.rejects(
      () => prepareRuntimePlanOutputFact({
        jobId: JOB_ID, attemptId: writer.attemptId, jobPayloadJson: makeJobPayload(),
        factPayload: makePlanOutputFact("/workspace/work/ok.md", cleanSha),
        readWorkspaceFile, retainArtifact: (a) => writer.retainPlanOutputArtifact(a), blobDir,
      }),
      (err: unknown) => err instanceof ControlInputError && err.code === "invalid_payload" && /8MiB/.test(err.message),
    );

    const manifest = await readEvidenceManifest(JOB_ID);
    assert.equal(manifest?.capture_error, undefined);
  });
});

test("assertRuntimePlanTaskOutputsBeforeDone rejects missing outputs and accepts complete retained outputs", async () => {
  await withTempBlobDir(async (blobDir) => {
    const content = Buffer.from("verified plan output", "utf8");
    const writer = new JobEvidenceWriter(JOB_ID, "pi", ATTEMPT_ID);
    const retained = await writer.retainPlanOutputArtifact({ name: "inventory.md", content });
    const binding = makePlanOutputFact(retained.path, retained.sha256, ["inventory.md"]).artifact.extensions["plan.output"];

    const emptyDb = (async () => []) as unknown as typeof sql;
    await assert.rejects(
      () => assertRuntimePlanTaskOutputsBeforeDone({
        db: emptyDb,
        jobId: JOB_ID,
        attemptId: ATTEMPT_ID,
        projectId: PROJECT_ID,
        canvasId: CANVAS_ID,
        jobPayloadJson: makeJobPayload(["inventory.md", "summary.md"]),
        controlToolNames: ["emit_fact", "mark_job_done"],
        blobDir,
      }),
      (err: unknown) => {
        assert.ok(err instanceof ControlInputError);
        assert.equal(err.code, "invalid_done");
        assert.match(err.message, /inventory\.md/);
        assert.match(err.message, /summary\.md/);
        assert.match(err.message, /plan\.output/);
        return true;
      },
    );

    let call = 0;
    const readyDb = (async () => {
      call += 1;
      if (call === 1) {
        return [{
          node_id: "77777777-7777-4777-8777-777777777777",
          artifact_id: "88888888-8888-4888-8888-888888888888",
          extensions_json: { "plan.output": binding },
          event_id: "evt-fact-1",
          payload_json: { artifact: { extensions: { "plan.output": binding } } },
        }];
      }
      return [{ id: "99999999-9999-4999-8999-999999999999", uri: retained.path, sha256: retained.sha256 }];
    }) as unknown as typeof sql;

    await assert.doesNotReject(() => assertRuntimePlanTaskOutputsBeforeDone({
      db: readyDb,
      jobId: JOB_ID,
      attemptId: ATTEMPT_ID,
      projectId: PROJECT_ID,
      canvasId: CANVAS_ID,
      jobPayloadJson: makeJobPayload(["inventory.md"]),
      controlToolNames: ["emit_fact", "mark_job_done"],
      blobDir,
    }));
  });
});

test("acceptedCompletionSupersedesRunnerFailure keeps finalized manifest capture_error empty", async () => {
  await withTempBlobDir(async () => {
    const writer = new JobEvidenceWriter(JOB_ID, "pi", ATTEMPT_ID);
    const result = {
      error: "Pi message ended: error: 409 COMPLETION_ALREADY_ACCEPTED",
      errorKind: "runner" as const,
      terminalOutcome: "failure" as const,
      runnerErrorSource: "structured_terminal" as const,
      runnerErrorCode: "COMPLETION_ALREADY_ACCEPTED" as const,
    };
    assert.equal(acceptedCompletionSupersedesRunnerFailure(result, true), true);
    assert.equal(evidenceFinalizeCaptureError(result, true), undefined);
    assert.equal(evidenceFinalizeCaptureError(result, false), result.error);
    const finalized = await writer.finalize(evidenceFinalizeCaptureError(result, true));
    assert.equal(finalized.manifest.capture_error, undefined);
  });
});
