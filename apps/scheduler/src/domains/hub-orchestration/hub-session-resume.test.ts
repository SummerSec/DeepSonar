import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { config } from "../../config.js";
import { clearJobEvidenceWritersForTests, JobEvidenceWriter, type JobEvidenceManifest } from "../../evidence.js";
import {
  extractAssistantTextExcerpt,
  extractHubResumeSourceJobId,
  formatRecentHumanMessagesSection,
  inspectHubResumeArchiveEligibility,
  prepareHubResumeContext,
  previewHubResumeForTarget,
} from "./hub-session-resume.js";

test("extractHubResumeSourceJobId only accepts canonical UUID on trigger.resume_from_job_id", () => {
  const valid = "11111111-1111-4111-8111-111111111111";
  assert.equal(extractHubResumeSourceJobId({ trigger: { kind: "human_message", resume_from_job_id: valid } }), valid);
  assert.equal(extractHubResumeSourceJobId(JSON.stringify({ trigger: { resume_from_job_id: valid } })), valid);
  assert.equal(extractHubResumeSourceJobId({ trigger: { resume_from_job_id: "not-a-uuid" } }), null);
  assert.equal(extractHubResumeSourceJobId({ trigger: { kind: "canvas_idle" } }), null);
});

test("extractAssistantTextExcerpt keeps recent assistant turns bounded and separates tool/user boundaries", () => {
  const records = [
    { type: "text.delta", delta: "第一段分析：" },
    { type: "text.delta", delta: "重点看 /api/v1。" },
    { type: "tool.call.started", toolName: "bash" },
    { type: "text.delta", delta: "第二段结论：建议补充测试 /api/v2/admin 越权。" },
  ];
  assert.equal(
    extractAssistantTextExcerpt(records, 200),
    "第一段分析：重点看 /api/v1。\n\n第二段结论：建议补充测试 /api/v2/admin 越权。",
  );
  const capped = extractAssistantTextExcerpt(records, 24);
  assert.ok(capped.includes("/api/v2/admin"));
});

test("formatRecentHumanMessagesSection preserves full bounded body, ack_summary, and redacts secrets", () => {
  const text = formatRecentHumanMessagesSection([
    {
      id: "m-1",
      target_kind: "hub",
      body: "请重点看 /api/v2/admin，顺便不要泄露 Authorization: Bearer secret_token_12345",
      delivery_status: "acknowledged",
      ack_summary: "已派发 recon 排查 admin",
    },
  ]);
  assert.match(text, /\/api\/v2\/admin/);
  assert.match(text, /ack_summary=已派发 recon 排查 admin/);
  assert.doesNotMatch(text, /secret_token_12345/);
});

test("inspectHubResumeArchiveEligibility enforces Pi version, CLI match, and archive integrity", () => {
  const sessionId = "22222222-2222-4222-8222-222222222222";
  const attemptId = "33333333-3333-4333-8333-333333333333";
  const validManifest: JobEvidenceManifest = {
    v: 1,
    job_id: "11111111-1111-4111-8111-111111111111",
    cli: "pi",
    session_id: sessionId,
    created_at: "2026-12-14T10:00:00.000Z",
    finalized_at: "2026-12-14T10:01:00.000Z",
    files: [{ name: `${sessionId}.jsonl`, path: `attempts/${attemptId}/sessions/${sessionId}.jsonl`, kind: "main", bytes: 120, sha256: "a".repeat(64) }],
  };

  const ok = inspectHubResumeArchiveEligibility({
    sourceCli: "pi",
    targetCli: "pi",
    targetAdapterVersion: "1.10.0",
    manifest: validManifest,
    sourceAttemptId: attemptId,
    sourceSessionId: sessionId,
  });
  assert.equal(ok.eligible, true);

  const dsh = inspectHubResumeArchiveEligibility({
    sourceCli: "dsh",
    targetCli: "dsh",
    targetAdapterVersion: "1.0.0",
    manifest: { ...validManifest, cli: "dsh" },
    sourceAttemptId: attemptId,
    sourceSessionId: sessionId,
  });
  assert.equal(dsh.eligible, false);
  assert.equal(dsh.reason, "adapter_has_no_persistent_resume");

  const mismatch = inspectHubResumeArchiveEligibility({
    sourceCli: "dsh",
    targetCli: "pi",
    targetAdapterVersion: "1.10.0",
    manifest: validManifest,
    sourceAttemptId: attemptId,
    sourceSessionId: sessionId,
  });
  assert.equal(mismatch.eligible, false);
  assert.equal(mismatch.reason, "cli_mismatch");
});

test("prepareHubResumeContext imports clean Pi evidence session natively and degrades OM/DSH sessions honestly", async () => {
  const canvasId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const sourceHubId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const omHubId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  const newHubId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
  const attemptId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
  const sessionId = "ffffffff-ffff-4fff-8fff-ffffffffffff";
  const wipe = async (jobId: string) => {
    clearJobEvidenceWritersForTests();
    await rm(path.join(config.storage.blobDir, "jobs", jobId), { recursive: true, force: true });
  };
  await wipe(sourceHubId);
  await wipe(omHubId);
  try {
    // Write a clean archived Pi session.jsonl for sourceHubId.
    const piSessionContent = [
      JSON.stringify({ type: "session", version: 3, id: sessionId, cwd: "/workspace", timestamp: "2026-12-14T10:00:00.000Z" }),
      JSON.stringify({ type: "message", id: "m1", parentId: null, timestamp: "2026-12-14T10:00:01.000Z", message: { role: "user", content: "请排查鉴权逻辑" } }),
      JSON.stringify({ type: "message", id: "m2", parentId: "m1", timestamp: "2026-12-14T10:00:02.000Z", message: { role: "assistant", content: [{ type: "text", text: "初步怀疑 /api/v2/admin 缺少角色校验。" }] } }),
    ].join("\n") + "\n";
    const cleanWriter = new JobEvidenceWriter(sourceHubId, "pi", attemptId);
    cleanWriter.setSession({
      cli: "pi",
      sessionId,
      artifacts: [{ name: `${sessionId}.jsonl`, sourcePath: "/unused", kind: "main", content: piSessionContent }],
    });
    await cleanWriter.finalize();

    // Write a Pi session containing OM records + normalized stream for omHubId (must degrade to structured_excerpt).
    const omSessionContent = [
      JSON.stringify({ type: "session", version: 3, id: sessionId, cwd: "/workspace", timestamp: "2026-12-14T10:00:00.000Z" }),
      JSON.stringify({ type: "custom", customType: "om.observation", id: "om1", parentId: null }),
    ].join("\n") + "\n";
    const omWriter = new JobEvidenceWriter(omHubId, "pi", attemptId);
    await omWriter.appendNormalizedPersisted({ type: "text.delta", delta: "OM 压缩会话的最终答复：发现 SSRF 线索。" });
    omWriter.setSession({
      cli: "pi",
      sessionId,
      artifacts: [{ name: `${sessionId}.jsonl`, sourcePath: "/unused", kind: "main", content: omSessionContent }],
    });
    await omWriter.finalize();

    const makeFakeDb = (targetSourceId: string, cli: "pi" | "dsh", summary: string | null) =>
      ((strings: TemplateStringsArray) => {
        const text = strings.join("");
        if (text.includes("FROM jobs j")) {
          return Promise.resolve([{
            id: targetSourceId,
            status: "succeeded",
            summary,
            agent_snapshot_json: { agent_cli: cli },
            attempt_id: attemptId,
            session_id: sessionId,
          }]);
        }
        if (text.includes("FROM human_messages")) {
          return Promise.resolve([{
            id: "11111111-2222-4333-8444-555555555555",
            target_kind: "hub",
            body: "请顺着上次第 2 个疑点继续深挖",
            delivery_status: "acknowledged",
            ack_summary: "已记录并纳入分析",
            planned_at: "2026-12-14T10:05:00.000Z",
          }]);
        }
        return Promise.resolve([]);
      }) as never;

    const piSnapshot = { agent_cli: "pi", agent_runtime: { adapter_version: "1.10.0" } };
    const preview = await previewHubResumeForTarget(makeFakeDb(sourceHubId, "pi", null), {
      canvasId,
      sourceJobId: sourceHubId,
      targetSnapshot: piSnapshot,
    });
    assert.equal(preview.mode, "restricted_native");
    assert.equal(preview.status, "supported");

    const nativeCtx = await prepareHubResumeContext(makeFakeDb(sourceHubId, "pi", "旧轮摘要"), {
      jobId: newHubId,
      canvasId,
      payloadJson: { trigger: { kind: "human_message", resume_from_job_id: sourceHubId } },
      snapshot: piSnapshot,
      managedSecrets: [],
    });
    assert.ok(nativeCtx);
    assert.equal(nativeCtx.mode, "restricted_native");
    assert.ok(nativeCtx.nativeSession);
    assert.equal(nativeCtx.nativeSession.cli, "pi");
    assert.match(nativeCtx.nativeSession.content, /\/api\/v2\/admin/);
    assert.match(nativeCtx.continuationInput, /必须以本轮最新画布 YAML/);
    assert.match(nativeCtx.continuationInput, /请顺着上次第 2 个疑点继续深挖/);

    const omDegraded = await prepareHubResumeContext(makeFakeDb(omHubId, "pi", "OM 轮次摘要"), {
      jobId: newHubId,
      canvasId,
      payloadJson: { trigger: { kind: "human_message", resume_from_job_id: omHubId } },
      snapshot: piSnapshot,
      managedSecrets: [],
    });
    assert.ok(omDegraded);
    assert.equal(omDegraded.mode, "structured_excerpt");
    assert.equal(omDegraded.nativeSession, undefined);
    assert.equal(omDegraded.reason, "transformed_context_requires_structured");
    assert.match(omDegraded.continuationInput, /发现 SSRF 线索/);
    assert.match(omDegraded.continuationInput, /OM 轮次摘要/);
  } finally {
    await wipe(sourceHubId);
    await wipe(omHubId);
  }
});
