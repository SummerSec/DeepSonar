import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { config } from "../../config.js";
import { clearJobEvidenceWritersForTests, JobEvidenceWriter, type JobEvidenceManifest } from "../../evidence.js";
import {
  evaluateHubResumeSourceSafety,
  extractAssistantTextExcerpt,
  extractCanvasRevisionFromJobPayload,
  extractHubResumeSourceJobId,
  formatHubDeltaResumeGuidance,
  formatRecentHumanMessagesSection,
  inspectHubResumeArchiveEligibility,
  isAutoHubResumeEligibleTrigger,
  normalizeHubResumeModel,
  persistHubResumeEvidence,
  prepareHubResumeContext,
  previewHubResumeForTarget,
  redactPiSessionRecord,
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

test("formatRecentHumanMessagesSection scopes strictly to selected historical Hub, keeps ack_summary, and redacts secrets", () => {
  const hubA = "aaaaaaaa-1111-4111-8111-111111111111";
  const workerB = "bbbbbbbb-2222-4222-8222-222222222222";
  const hubC = "cccccccc-3333-4333-8333-333333333333";
  const text = formatRecentHumanMessagesSection([
    {
      id: "m-1",
      target_kind: "hub",
      target_job_id: hubA,
      body: "请重点看 /api/v2/admin，顺便不要泄露 Authorization: Bearer secret_token_12345",
      delivery_status: "acknowledged",
      ack_summary: "已派发 recon 排查 admin",
    },
    {
      id: "m-2",
      target_kind: "job",
      target_job_id: workerB,
      body: "给 Worker B 的私聊：内部调试口令 private-worker-note",
      delivery_status: "acknowledged",
      ack_summary: "worker B 已收到",
    },
    {
      id: "m-3",
      target_kind: "hub",
      target_job_id: hubC,
      body: "另一历史 Hub C 的指令：other-hub-round-note",
      delivery_status: "acknowledged",
      ack_summary: "hub C 已收到",
    },
  ], { sourceJobId: hubA });
  assert.match(text, /\/api\/v2\/admin/);
  assert.match(text, /ack_summary=已派发 recon 排查 admin/);
  assert.match(text, /仅限此轮，不含其他成员或其他轮次/);
  assert.doesNotMatch(text, /secret_token_12345/);
  assert.doesNotMatch(text, /private-worker-note/);
  assert.doesNotMatch(text, /other-hub-round-note/);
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
    targetAdapterVersion: "1.12.0",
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
    targetAdapterVersion: "1.12.0",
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

    const workerBId = "99999999-9999-4999-8999-999999999999";
    const otherHubId = "88888888-8888-4888-8888-888888888888";
    const observedJobSql: string[] = [];
    const observedMessageSql: Array<{ sqlText: string; values: unknown[] }> = [];
    const makeFakeDb = (targetSourceId: string, cli: "pi" | "dsh", summary: string | null) =>
      ((strings: TemplateStringsArray, ...values: unknown[]) => {
        const text = strings.join("?");
        if (text.includes("FROM jobs j")) {
          observedJobSql.push(text);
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
          observedMessageSql.push({ sqlText: text, values });
          // Intentionally return mixed same-canvas recipients to verify defense-in-depth filtering as well as SQL scoping.
          return Promise.resolve([
            {
              id: "11111111-2222-4333-8444-555555555555",
              target_kind: "hub",
              target_job_id: targetSourceId,
              body: "请顺着上次第 2 个疑点继续深挖",
              delivery_status: "acknowledged",
              ack_summary: "已记录并纳入分析",
              planned_at: "2026-12-14T10:05:00.000Z",
            },
            {
              id: "22222222-2222-4333-8444-555555555555",
              target_kind: "job",
              target_job_id: workerBId,
              body: "发给 Worker B 的独立私聊内容 LEAK_WORKER_B",
              delivery_status: "acknowledged",
              ack_summary: "worker ack",
              planned_at: "2026-12-14T10:06:00.000Z",
            },
            {
              id: "33333333-2222-4333-8444-555555555555",
              target_kind: "hub",
              target_job_id: otherHubId,
              body: "发给另一轮历史 Hub 的内容 LEAK_OTHER_HUB",
              delivery_status: "acknowledged",
              ack_summary: "other hub ack",
              planned_at: "2026-12-14T10:07:00.000Z",
            },
          ]);
        }
        return Promise.resolve([]);
      }) as never;

    const piSnapshot = { agent_cli: "pi", agent_runtime: { adapter_version: "1.12.0" } };
    const preview = await previewHubResumeForTarget(makeFakeDb(sourceHubId, "pi", null), {
      canvasId,
      sourceJobId: sourceHubId,
      targetSnapshot: piSnapshot,
    });
    assert.equal(preview.mode, "restricted_native");
    assert.equal(preview.status, "supported");
    assert.equal(preview.scope, "selected_hub_only");

    const nativeCtx = await prepareHubResumeContext(makeFakeDb(sourceHubId, "pi", "旧轮摘要"), {
      jobId: newHubId,
      canvasId,
      payloadJson: { trigger: { kind: "human_message", resume_from_job_id: sourceHubId } },
      snapshot: piSnapshot,
      managedSecrets: [],
    });
    assert.ok(nativeCtx);
    assert.equal(nativeCtx.mode, "restricted_native");
    assert.equal(nativeCtx.scope, "selected_hub_only");
    assert.ok(nativeCtx.nativeSession);
    assert.equal(nativeCtx.nativeSession.cli, "pi");
    assert.match(nativeCtx.nativeSession.content, /\/api\/v2\/admin/);
    assert.match(nativeCtx.continuationInput, /必须以本轮最新画布 YAML/);
    assert.match(nativeCtx.continuationInput, /请顺着上次第 2 个疑点继续深挖/);
    assert.doesNotMatch(nativeCtx.continuationInput, /LEAK_WORKER_B/);
    assert.doesNotMatch(nativeCtx.continuationInput, /LEAK_OTHER_HUB/);
    assert.ok(observedMessageSql.length > 0);
    assert.match(observedMessageSql[0]!.sqlText, /target_kind = 'hub'/);
    assert.match(observedMessageSql[0]!.sqlText, /target_job_id = \?/);
    assert.deepEqual(observedMessageSql[0]!.values, [canvasId, sourceHubId]);

    const omDegraded = await prepareHubResumeContext(makeFakeDb(omHubId, "pi", "OM 轮次摘要"), {
      jobId: newHubId,
      canvasId,
      payloadJson: { trigger: { kind: "human_message", resume_from_job_id: omHubId } },
      snapshot: piSnapshot,
      managedSecrets: [],
    });
    assert.ok(omDegraded);
    assert.equal(omDegraded.mode, "structured_excerpt");
    assert.equal(omDegraded.scope, "selected_hub_only");
    assert.equal(omDegraded.nativeSession, undefined);
    assert.equal(omDegraded.reason, "transformed_context_requires_structured");
    assert.match(omDegraded.continuationInput, /发现 SSRF 线索/);
    assert.match(omDegraded.continuationInput, /OM 轮次摘要/);
    assert.doesNotMatch(omDegraded.continuationInput, /LEAK_WORKER_B/);
    assert.doesNotMatch(omDegraded.continuationInput, /LEAK_OTHER_HUB/);

    // 回归 #1800：显式续接查询绝不得引用不存在的 jobs.summary，必须经 canvas_nodes 读取 body_json->>'summary'
    assert.ok(observedJobSql.length >= 3);
    for (const query of observedJobSql) {
      assert.doesNotMatch(query, /\bj\.summary\b/i, "不得查询不存在的 j.summary 列");
    }
    const prepareJobQueries = observedJobSql.slice(1);
    for (const query of prepareJobQueries) {
      assert.match(query, /LEFT JOIN LATERAL[\s\S]*SELECT body_json FROM canvas_nodes/i);
      assert.match(query, /COALESCE\(n\.body_json->>'summary',\s*''\)\s+AS\s+summary/i);
    }
  } finally {
    await wipe(sourceHubId);
    await wipe(omHubId);
  }
});

test("A-T3: auto Hub session reuse covers regular same-canvas rounds with canvas_revision delta query and excludes compact retry / user_task", async () => {
  assert.equal(extractCanvasRevisionFromJobPayload({ runtime_evidence: { canvas_revision: "17" } }), "17");
  assert.equal(extractCanvasRevisionFromJobPayload({ canvas_revision: 23 }), "23");
  assert.equal(extractCanvasRevisionFromJobPayload({ runtime_evidence: { canvas_revision: "bad" } }), null);

  assert.equal(isAutoHubResumeEligibleTrigger({ trigger: { kind: "graph_progress" } }), true);
  assert.equal(isAutoHubResumeEligibleTrigger({ trigger: { kind: "canvas_idle" } }), true);
  assert.equal(isAutoHubResumeEligibleTrigger({ trigger: { kind: "verify_rework" } }), true);
  assert.equal(isAutoHubResumeEligibleTrigger({ trigger: { kind: "user_task" } }), false);
  assert.equal(isAutoHubResumeEligibleTrigger({ trigger: { kind: "completion_recovery" } }), false);
  assert.equal(isAutoHubResumeEligibleTrigger({ trigger: { kind: "graph_progress", disable_auto_resume: true } }), false);
  assert.equal(
    isAutoHubResumeEligibleTrigger({
      trigger: { kind: "graph_progress" },
      context_window_compact_retry: {
        requested: true,
        reason: "context_window_exceeded",
        requested_at: "2026-12-23T00:00:00.000Z",
      },
    }),
    false,
  );

  assert.match(
    formatHubDeltaResumeGuidance({ sinceCanvasRevision: "17", currentCanvasRevision: "21" }),
    /graph_query\(\{"kind":"delta","since_revision":"17","limit":50\}\)/,
  );
  assert.match(
    formatHubDeltaResumeGuidance({ sinceCanvasRevision: null }),
    /graph_query\(\{"kind":"overview"\}\)/,
  );

  const canvasId = "11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const prevHubId = "22222222-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const nextHubId = "33333333-cccc-4ccc-8ccc-cccccccccccc";
  const attemptId = "44444444-dddd-4ddd-8ddd-dddddddddddd";
  const sessionId = "55555555-eeee-4eee-8eee-eeeeeeeeeeee";
  const wipe = async (jobId: string) => {
    clearJobEvidenceWritersForTests();
    await rm(path.join(config.storage.blobDir, "jobs", jobId), { recursive: true, force: true });
  };
  await wipe(prevHubId);
  try {
    const piSessionContent = [
      JSON.stringify({ type: "session", version: 3, id: sessionId, cwd: "/workspace", timestamp: "2026-12-23T10:00:00.000Z" }),
      JSON.stringify({ type: "message", id: "m1", parentId: null, timestamp: "2026-12-23T10:00:01.000Z", message: { role: "user", content: "第一轮分析" } }),
      JSON.stringify({ type: "message", id: "m2", parentId: "m1", timestamp: "2026-12-23T10:00:02.000Z", message: { role: "assistant", content: [{ type: "text", text: "已派发 explore 排查登录接口。" }] } }),
    ].join("\n") + "\n";
    const writer = new JobEvidenceWriter(prevHubId, "pi", attemptId);
    writer.setSession({
      cli: "pi",
      sessionId,
      artifacts: [{ name: `${sessionId}.jsonl`, sourcePath: "/unused", kind: "main", content: piSessionContent }],
    });
    await writer.finalize();

    const observedAutoJobSql: string[] = [];
    const makeAutoDb = (sourceModel: string | null) =>
      ((strings: TemplateStringsArray) => {
        const text = strings.join("?");
        if (text.includes("FROM jobs j")) {
          observedAutoJobSql.push(text);
          return Promise.resolve([
            {
              id: prevHubId,
              status: "succeeded",
              summary: "第一轮已派发 explore",
              payload_json: { runtime_evidence: { canvas_revision: "17" } },
              agent_snapshot_json: { agent_cli: "pi", model: sourceModel },
              attempt_id: attemptId,
              session_id: sessionId,
            },
          ]);
        }
        if (text.includes("FROM human_messages")) {
          return Promise.resolve([]);
        }
        return Promise.resolve([]);
      }) as never;

    const autoCtx = await prepareHubResumeContext(makeAutoDb("claude-sonnet"), {
      jobId: nextHubId,
      canvasId,
      payloadJson: { trigger: { kind: "graph_progress" } },
      snapshot: { agent_cli: "pi", model: "claude-sonnet", agent_runtime: { adapter_version: "1.12.0" } },
      currentCanvasRevision: "21",
      managedSecrets: [],
    });
    assert.ok(autoCtx);
    assert.equal(autoCtx.scope, "same_canvas_auto");
    assert.equal(autoCtx.mode, "restricted_native");
    assert.equal(autoCtx.sourceJobId, prevHubId);
    assert.equal(autoCtx.sinceCanvasRevision, "17");
    assert.ok(autoCtx.nativeSession);
    assert.match(autoCtx.continuationInput, /"kind":"delta","since_revision":"17","limit":50/);

    // 模型切换时自动复用安全跳过（返回 null，不强行复用不兼容会话）
    const mismatchModel = await prepareHubResumeContext(makeAutoDb("claude-sonnet"), {
      jobId: nextHubId,
      canvasId,
      payloadJson: { trigger: { kind: "graph_progress" } },
      snapshot: { agent_cli: "pi", model: "gpt-5", agent_runtime: { adapter_version: "1.12.0" } },
      currentCanvasRevision: "21",
      managedSecrets: [],
    });
    assert.equal(mismatchModel, null);

    // 首次任务不触发自动复用
    const firstRound = await prepareHubResumeContext(makeAutoDb("claude-sonnet"), {
      jobId: nextHubId,
      canvasId,
      payloadJson: { trigger: { kind: "user_task" } },
      snapshot: { agent_cli: "pi", model: "claude-sonnet", agent_runtime: { adapter_version: "1.12.0" } },
      currentCanvasRevision: "1",
      managedSecrets: [],
    });
    assert.equal(firstRound, null);

    // 回归 #1800：same_canvas_auto 查询绝不得引用 j.summary，必须经 canvas_nodes 读取摘要
    assert.ok(observedAutoJobSql.length >= 2);
    for (const query of observedAutoJobSql) {
      assert.doesNotMatch(query, /\bj\.summary\b/i, "自动续接查询不得引用不存在的 j.summary 列");
      assert.match(query, /LEFT JOIN LATERAL[\s\S]*SELECT body_json FROM canvas_nodes/i);
      assert.match(query, /COALESCE\(n\.body_json->>'summary',\s*''\)\s+AS\s+summary/i);
    }
  } finally {
    await wipe(prevHubId);
  }
});

test("Hub 自动续接覆盖 verify_failed / human_comment / manual / human_message(auto)，且严格拒绝 fresh 与 compact retry", () => {
  for (const kind of [
    "verify_failed",
    "human_comment",
    "hub_finding",
    "manual_resume",
    "manual_run_hub_now",
    "resume_session",
  ]) {
    assert.equal(isAutoHubResumeEligibleTrigger({ trigger: { kind } }), true, `trigger ${kind} 应允许自动续接`);
  }
  assert.equal(isAutoHubResumeEligibleTrigger({ trigger: { kind: "human_message" } }), true);
  assert.equal(isAutoHubResumeEligibleTrigger({ trigger: { kind: "human_message", hub_mode: "auto" } }), true);
  assert.equal(isAutoHubResumeEligibleTrigger({ trigger: { kind: "human_message", hub_mode: "fresh" } }), false);
  assert.equal(isAutoHubResumeEligibleTrigger({ trigger: { kind: "human_message", disable_auto_resume: true } }), false);
  assert.equal(isAutoHubResumeEligibleTrigger({ trigger: { kind: "task_start" } }), false);

  assert.equal(normalizeHubResumeModel({ model: "anthropic/claude-sonnet-4-5" }), "claude-sonnet-4-5");
  assert.equal(normalizeHubResumeModel({ model: "claude-sonnet-4-5" }), "claude-sonnet-4-5");
  assert.equal(normalizeHubResumeModel({ model: null, upstream_model: "openai/gpt-5" }), "gpt-5");
  assert.equal(normalizeHubResumeModel({}), null);
});

test("Pi 1.10.0 真实会话含 CRLF/空行/reasoning/toolCall/敏感赋值与多轮链式续接均稳定命中 restricted_native", async () => {
  const canvasId = "12121212-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const hubR1 = "23232323-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const hubR2 = "34343434-cccc-4ccc-8ccc-cccccccccccc";
  const hubR3 = "45454545-dddd-4ddd-8ddd-dddddddddddd";
  const attemptR1 = "56565656-eeee-4eee-8eee-eeeeeeeeeeee";
  const attemptR2 = "67676767-ffff-4fff-8fff-ffffffffffff";
  const sessionId = "78787878-1111-4111-8111-111111111111";
  const managedSecret = "live-managed-secret-xyz987";

  // 确认 redactPiSessionRecord 保留结构字段且不误伤短字面量（如 token: 1），同时脱敏未加引号的 Bearer/Basic/api_key/password/Cookie 与 JSON 内凭据
  const sampleRecord = {
    type: "message",
    id: "m_1",
    parentId: null,
    timestamp: "2026-12-24T00:00:01.000Z",
    message: {
      role: "assistant",
      content: [
        {
          type: "text",
          text: [
            `检查结果：页面 1 返回 token: 1，授权头 Authorization: Bearer secret_token_12345，`,
            `基础认证 Authorization: Basic dXNlcjpwYXNz，`,
            `未加引号 api_key=sk_unquoted_98765，password=MyRawPass!2026，secret=top_secret_xyz，`,
            `请求链接 https://target.local/api?api_key=sk_query_555&page=1，`,
            `Cookie: session_id=cookie_secret_777; csrf=csrf_secret_888，`,
            `引号赋值 api_key="secret_inline_999"，JSON 输出 {"api_key":"sk_json_333","token":"1"}，`,
            `托管值 ${managedSecret}`,
          ].join(""),
        },
        {
          type: "toolCall",
          id: "call_9",
          name: "bash",
          arguments: {
            command: "curl -H 'Authorization: Bearer arg_bearer_444' https://target.local/v1?access_token=arg_tok_555",
          },
        },
      ],
      usage: { input: 100, output: 20, totalTokens: 120 },
    },
  };
  const redactedSample = redactPiSessionRecord(sampleRecord, [managedSecret]) as {
    id: string;
    timestamp: string;
    message: {
      content: [
        { text: string },
        { arguments: { command: string } },
      ];
      usage: { totalTokens: number };
    };
  };
  assert.equal(redactedSample.id, "m_1");
  assert.equal(redactedSample.timestamp, "2026-12-24T00:00:01.000Z");
  assert.equal(redactedSample.message.usage.totalTokens, 120);
  const redactedText = redactedSample.message.content[0].text;
  assert.match(redactedText, /页面 1 返回 token: 1/);
  assert.match(redactedText, /&page=1/);
  assert.match(redactedText, /"token":"1"/);
  for (const leaked of [
    "secret_token_12345",
    "dXNlcjpwYXNz",
    "sk_unquoted_98765",
    "MyRawPass!2026",
    "top_secret_xyz",
    "sk_query_555",
    "cookie_secret_777",
    "csrf_secret_888",
    "secret_inline_999",
    "sk_json_333",
    managedSecret,
  ]) {
    assert.ok(!redactedText.includes(leaked), `未脱敏凭据泄露: ${leaked}`);
  }
  const redactedCmd = redactedSample.message.content[1].arguments.command;
  assert.doesNotMatch(redactedCmd, /arg_bearer_444/);
  assert.doesNotMatch(redactedCmd, /arg_tok_555/);
  // 二次脱敏保持幂等
  assert.deepEqual(redactPiSessionRecord(redactedSample, [managedSecret]), redactedSample);

  const wipe = async (jobId: string) => {
    clearJobEvidenceWritersForTests();
    await rm(path.join(config.storage.blobDir, "jobs", jobId), { recursive: true, force: true });
  };
  await wipe(hubR1);
  await wipe(hubR2);
  try {
    // 模拟真实 Pi 1.10.0 会话（CRLF、空行、model_change、thinking_level_change、reasoning、toolCall、toolResult）
    const r1SessionContent = [
      JSON.stringify({ type: "session", version: 3, id: sessionId, cwd: "/workspace", timestamp: "2026-12-24T10:00:00.000Z" }),
      JSON.stringify({ type: "model_change", id: "mc_01", parentId: null, timestamp: "2026-12-24T10:00:00.100Z", provider: "anthropic", modelId: "claude-sonnet" }),
      "",
      JSON.stringify({ type: "thinking_level_change", id: "th_02", parentId: "mc_01", timestamp: "2026-12-24T10:00:00.200Z", thinkingLevel: "medium" }),
      JSON.stringify({ type: "message", id: "u_03", parentId: "th_02", timestamp: "2026-12-24T10:00:01.000Z", message: { role: "user", content: [{ type: "text", text: "第一轮分析：排查 /api/v1/orders" }] } }),
      JSON.stringify({
        type: "message",
        id: "a_04",
        parentId: "u_03",
        timestamp: "2026-12-24T10:00:02.000Z",
        message: {
          role: "assistant",
          content: [
            { type: "reasoning", text: "internal reasoning should be stripped cleanly" },
            { type: "toolCall", id: "call_1", name: "bash", arguments: { command: "deepsonar-ctl op graph_query --json '{\"kind\":\"overview\"}'" } },
            { type: "text", text: `已完成第 1 轮梳理，发现 /api/v1/orders 鉴权边界，清理 ${managedSecret}` },
          ],
          usage: { input: 1000, output: 120, totalTokens: 1120 },
          stopReason: "stop",
        },
      }),
      JSON.stringify({ type: "message", id: "tr_05", parentId: "a_04", timestamp: "2026-12-24T10:00:03.000Z", message: { role: "toolResult", toolCallId: "call_1", toolName: "bash", content: [{ type: "text", text: "overview ok token: 1\ntoken=live_unquoted_tok_777\nAuthorization: Bearer live_unquoted_bearer_999 api_key=live_unquoted_key_888" }], isError: false } }),
    ].join("\r\n") + "\r\n\r\n";

    const w1 = new JobEvidenceWriter(hubR1, "pi", attemptR1);
    w1.setSession({
      cli: "pi",
      sessionId,
      artifacts: [{ name: `${sessionId}.jsonl`, sourcePath: "/unused", kind: "main", content: r1SessionContent }],
    });
    await w1.finalize();

    const makeDbFor = (sourceId: string, sourceAttempt: string, sourceRev: string, sourceModel: string) =>
      ((strings: TemplateStringsArray) => {
        const text = strings.join("?");
        if (text.includes("FROM jobs j")) {
          return Promise.resolve([{
            id: sourceId,
            status: "succeeded",
            summary: "已完成上轮派发",
            payload_json: { runtime_evidence: { canvas_revision: sourceRev } },
            agent_snapshot_json: { agent_cli: "pi", model: sourceModel },
            attempt_id: sourceAttempt,
            session_id: sessionId,
          }]);
        }
        return Promise.resolve([]);
      }) as never;

    // Round 2（带 provider 前缀模型 + verify_failed 触发）必须命中 restricted_native
    const r2Ctx = await prepareHubResumeContext(makeDbFor(hubR1, attemptR1, "10", "anthropic/claude-sonnet"), {
      jobId: hubR2,
      canvasId,
      payloadJson: { trigger: { kind: "verify_failed" } },
      snapshot: { agent_cli: "pi", model: "claude-sonnet", agent_runtime: { adapter_version: "1.12.0" } },
      currentCanvasRevision: "14",
      managedSecrets: [managedSecret],
    });
    assert.ok(r2Ctx);
    assert.equal(r2Ctx.mode, "restricted_native");
    assert.equal(r2Ctx.status, "supported");
    assert.ok(r2Ctx.nativeSession);
    assert.equal(r2Ctx.nativeSession.sessionId, sessionId);
    assert.match(r2Ctx.nativeSession.content, /\[Historical tool proposal: bash\]/);
    assert.match(r2Ctx.nativeSession.content, /已完成第 1 轮梳理/);
    assert.doesNotMatch(r2Ctx.nativeSession.content, new RegExp(managedSecret));
    assert.doesNotMatch(r2Ctx.nativeSession.content, /live_unquoted_tok_777/);
    assert.doesNotMatch(r2Ctx.nativeSession.content, /live_unquoted_bearer_999/);
    assert.doesNotMatch(r2Ctx.nativeSession.content, /live_unquoted_key_888/);
    assert.match(r2Ctx.nativeSession.content, /overview ok token: 1/);
    assert.match(r2Ctx.nativeSession.content, /token=\[已保存密钥\]/);
    assert.doesNotMatch(r2Ctx.nativeSession.content, /internal reasoning should be stripped cleanly/);

    // 模拟 Round 2 导入 R1 会话后继续追加记录并归档，再验证 Round 3 链式续接依然命中 restricted_native
    const r2Records = r2Ctx.nativeSession.content.trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
    const lastId = String(r2Records.at(-1)!.id);
    const r2SessionContent = [
      ...r2Records.map((r) => JSON.stringify(r)),
      JSON.stringify({ type: "message", id: "u_r2", parentId: lastId, timestamp: "2026-12-24T10:05:00.000Z", message: { role: "user", content: "第 2 轮增量触发" } }),
      JSON.stringify({ type: "message", id: "a_r2", parentId: "u_r2", timestamp: "2026-12-24T10:05:05.000Z", message: { role: "assistant", content: [{ type: "text", text: "第 2 轮已派发 review 核验订单越权。" }] } }),
    ].join("\n") + "\n";

    const w2 = new JobEvidenceWriter(hubR2, "pi", attemptR2);
    w2.setSession({
      cli: "pi",
      sessionId,
      artifacts: [{ name: `${sessionId}.jsonl`, sourcePath: "/unused", kind: "main", content: r2SessionContent }],
    });
    await w2.finalize();

    const r3Ctx = await prepareHubResumeContext(makeDbFor(hubR2, attemptR2, "14", "claude-sonnet"), {
      jobId: hubR3,
      canvasId,
      payloadJson: { trigger: { kind: "human_message", hub_mode: "auto" } },
      snapshot: { agent_cli: "pi", model: "claude-sonnet", agent_runtime: { adapter_version: "1.12.0" } },
      currentCanvasRevision: "19",
      managedSecrets: [],
    });
    assert.ok(r3Ctx);
    assert.equal(r3Ctx.mode, "restricted_native");
    assert.equal(r3Ctx.scope, "same_canvas_auto");
    assert.equal(r3Ctx.sinceCanvasRevision, "14");
    assert.match(r3Ctx.nativeSession!.content, /第 2 轮已派发 review/);

    // 验证 persistHubResumeEvidence 同时写回 runtime_evidence.hub_resume 与 dispatched_prompt 续接段
    let capturedSql = "";
    const fakePersistDb = Object.assign(
      ((strings: TemplateStringsArray) => {
        capturedSql = strings.join("?");
        return Promise.resolve([]);
      }) as unknown as Record<string, unknown>,
      { json: (v: unknown) => v },
    );
    await persistHubResumeEvidence(fakePersistDb as never, hubR3, r3Ctx);
    assert.match(capturedSql, /UPDATE jobs/i);
    assert.match(capturedSql, /'hub_resume'/);
    assert.match(capturedSql, /'dispatched_prompt'/);

    // 验证 extractAssistantTextExcerpt 在无 text.delta 时可回退读取 run.settled.result
    assert.equal(
      extractAssistantTextExcerpt([{ type: "run.settled", result: "最终落盘答复：确认订单越权线索。" }], 200),
      "最终落盘答复：确认订单越权线索。",
    );
  } finally {
    await wipe(hubR1);
    await wipe(hubR2);
  }
});

test("Hub 自动续接与显式续接严格阻断未决外部效果、已取消/强停与权限撤回来源", async () => {
  // 1. 纯安全门禁核验
  assert.deepEqual(
    evaluateHubResumeSourceSafety({ scope: "same_canvas_auto", sourceStatus: "succeeded" }),
    { allowed: true },
  );
  assert.deepEqual(
    evaluateHubResumeSourceSafety({ scope: "same_canvas_auto", sourceStatus: "succeeded", hasUnsettledEffects: true }),
    { allowed: false, reason: "source_unsettled_effects" },
  );
  assert.deepEqual(
    evaluateHubResumeSourceSafety({ scope: "same_canvas_auto", sourceStatus: "cancelled" }),
    { allowed: false, reason: "source_hub_stopped_or_cancelled" },
  );
  assert.deepEqual(
    evaluateHubResumeSourceSafety({ scope: "same_canvas_auto", sourceStatus: "succeeded", hasStoppedAttempt: true }),
    { allowed: false, reason: "source_hub_stopped_or_cancelled" },
  );
  assert.deepEqual(
    evaluateHubResumeSourceSafety({ scope: "same_canvas_auto", sourceStatus: "failed" }),
    { allowed: false, reason: "source_hub_not_succeeded" },
  );
  assert.deepEqual(
    evaluateHubResumeSourceSafety({ scope: "same_canvas_auto", sourceStatus: "succeeded", hasRevokedGrants: true }),
    { allowed: false, reason: "source_permissions_revoked" },
  );
  assert.deepEqual(
    evaluateHubResumeSourceSafety({
      scope: "same_canvas_auto",
      sourceStatus: "succeeded",
      sourceSnapshot: { platform_tools: ["graph_query", "dispatch_task", "mark_job_done"] },
      targetSnapshot: { platform_tools: ["graph_query", "mark_job_done"] },
    }),
    { allowed: false, reason: "source_permissions_revoked" },
  );
  assert.deepEqual(
    evaluateHubResumeSourceSafety({
      scope: "same_canvas_auto",
      sourceStatus: "succeeded",
      sourceSnapshot: { network_policy: { allow_egress: true } },
      targetSnapshot: { network_policy: { allow_egress: false } },
    }),
    { allowed: false, reason: "source_permissions_revoked" },
  );
  assert.deepEqual(
    evaluateHubResumeSourceSafety({ scope: "same_canvas_auto", sourceStatus: "succeeded", scopeInactive: true }),
    { allowed: false, reason: "source_scope_inactive" },
  );

  // 2. prepareHubResumeContext 与 previewHubResumeForTarget 端到端阻断（确认 SQL 包含 job_attempt_effects / cancel_requested / revoke_reason 守卫）
  const canvasId = "abababab-1111-4111-8111-111111111111";
  const sourceHubId = "cdcdcdcd-1111-4111-8111-111111111111";
  const nextHubId = "efefefef-1111-4111-8111-111111111111";
  const capturedQueries: string[] = [];

  const makeGuardedDb = (overrides: Record<string, unknown>) =>
    ((strings: TemplateStringsArray, ...values: unknown[]) => {
      const text = strings.reduce((acc, part, idx) => acc + part + (idx < values.length ? String(values[idx]) : ""), "");
      if (text.includes("FROM jobs j")) {
        capturedQueries.push(text);
        return Promise.resolve([{
          id: sourceHubId,
          status: "succeeded",
          summary: "旧轮摘要",
          payload_json: { runtime_evidence: { canvas_revision: "10" } },
          agent_snapshot_json: { agent_cli: "pi", model: "claude-sonnet", platform_tools: ["graph_query", "dispatch_task"] },
          attempt_id: "11111111-2222-4333-8444-555555555555",
          session_id: "66666666-7777-4888-8999-000000000000",
          has_unsettled_effects: false,
          has_stopped_attempt: false,
          has_revoked_grants: false,
          scope_inactive: false,
          ...overrides,
        }]);
      }
      return Promise.resolve([]);
    }) as never;

  const targetSnapshot = {
    agent_cli: "pi",
    model: "claude-sonnet",
    platform_tools: ["graph_query", "dispatch_task"],
    agent_runtime: { adapter_version: "1.12.0" },
  };

  // 自动续接遇到 effect_pending/unknown、cancelled、cancel_requested、权限撤回、归档作用域时一律返回 null
  for (const blockedCase of [
    { name: "unsettled_effects", overrides: { has_unsettled_effects: true } },
    { name: "cancelled_status", overrides: { status: "cancelled" } },
    { name: "stopped_attempt", overrides: { has_stopped_attempt: true } },
    { name: "revoked_grants", overrides: { has_revoked_grants: true } },
    { name: "scope_inactive", overrides: { scope_inactive: true } },
  ]) {
    const autoResult = await prepareHubResumeContext(makeGuardedDb(blockedCase.overrides), {
      jobId: nextHubId,
      canvasId,
      payloadJson: { trigger: { kind: "graph_progress" } },
      snapshot: targetSnapshot,
      managedSecrets: [],
    });
    assert.equal(autoResult, null, `${blockedCase.name} 下自动续接必须 fail closed 返回 null`);
  }

  // 权限收窄（目标快照移除 dispatch_task）同样阻断自动续接
  const narrowedResult = await prepareHubResumeContext(makeGuardedDb({}), {
    jobId: nextHubId,
    canvasId,
    payloadJson: { trigger: { kind: "graph_progress" } },
    snapshot: { ...targetSnapshot, platform_tools: ["graph_query"] },
    managedSecrets: [],
  });
  assert.equal(narrowedResult, null);

  // 显式续接与预检对未决外部效果/撤权同样拒绝原生会话导入
  const explicitBlocked = await prepareHubResumeContext(makeGuardedDb({ has_unsettled_effects: true }), {
    jobId: nextHubId,
    canvasId,
    payloadJson: { trigger: { kind: "human_message", resume_from_job_id: sourceHubId } },
    snapshot: targetSnapshot,
    managedSecrets: [],
  });
  assert.ok(explicitBlocked);
  assert.equal(explicitBlocked.status, "rejected");
  assert.equal(explicitBlocked.reason, "source_unsettled_effects");
  assert.equal(explicitBlocked.nativeSession, undefined);

  const previewBlocked = await previewHubResumeForTarget(makeGuardedDb({ has_revoked_grants: true }), {
    canvasId,
    sourceJobId: sourceHubId,
    targetSnapshot,
  });
  assert.equal(previewBlocked.status, "rejected");
  assert.equal(previewBlocked.reason, "source_permissions_revoked");

  assert.ok(capturedQueries.length > 0);
  for (const sqlText of capturedQueries) {
    assert.match(sqlText, /FROM job_attempt_effects/i);
    assert.match(sqlText, /'effect_pending',\s*'unknown'/i);
    assert.match(sqlText, /cancel_requested = true/i);
    assert.match(sqlText, /revoke_reason/i);
  }
});
