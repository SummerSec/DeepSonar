import assert from "node:assert/strict";
import test from "node:test";
import { stableJsonStringify } from "../../prompt-prefix-stability.js";
import { resolveUsageWindow, type UsageWindow } from "./usage.js";
import { buildDashboardSummaryAudit, type SummaryAuditSourceRow } from "./summary-audit.js";

const NOW = new Date("2026-12-29T10:00:00.000+08:00");

function makeRow(overrides: Partial<SummaryAuditSourceRow> = {}): SummaryAuditSourceRow {
  return {
    job_id: "11111111-1111-4111-8111-111111111111",
    project_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    project_name: "核心网关",
    job_status: "succeeded",
    payload_json: {},
    job_created_at: "2026-12-28T10:00:00.000Z",
    job_started_at: "2026-12-28T10:01:00.000Z",
    job_finished_at: "2026-12-28T10:02:00.000Z",
    decision_outcome: "dispatched",
    decision_reason_code: null,
    decision_trigger_signal: "project_idle",
    ledger_requests: 0,
    ledger_settled: 0,
    ledger_unknown: 0,
    ledger_not_reported: 0,
    ledger_gateway_error: 0,
    ledger_settled_input_tokens: 0,
    ledger_settled_cache_read_input_tokens: 0,
    ledger_settled_cache_creation_input_tokens: 0,
    ledger_settled_output_tokens: 0,
    ledger_settled_total_tokens: 0,
    ledger_first_observed_at: null,
    missing_ledger_effects: 0,
    ...overrides,
  };
}

test("#1967 精确区分请求输入规模、摘要实际大小、提供方用量与不可取得费用，未知不为零", () => {
  const window = resolveUsageWindow({ period: "week", now: NOW }) as UsageWindow;
  const secretToken = "sk-ant-secret-do-not-leak-123456";
  const secretGoal = "绝密目标正文_GOAL_SECRET";
  const secretCanvasTitle = "绝密画布标题_CANVAS_SECRET";
  const secretFindingTitle = "绝密漏洞标题_FINDING_SECRET";
  const secretMessageBody = "绝密消息内容_MSG_SECRET";

  const summary = {
    slots: {
      running_count: 1,
      waiting_human_count: 0,
      idle_count: 0,
      completed_count: 0,
      failed_count: 0,
      paused_count: 0,
      scheduled_count: 0,
    },
    canvases: [{ canvas_id: "c1", title: secretCanvasTitle }],
    waiting_human_tasks: [],
    goal_messages: [{ id: "m1", body: secretMessageBody }],
    findings_summary: { confirmed_distinct_clusters: 1, truncated: false },
    recent_confirmed_findings: [{ id: "f1", title: secretFindingTitle }],
    active_shared_assets: [],
    recent_decisions: [],
  };
  const payload = {
    goal_round_number: 2,
    goal_revision: 5,
    goal_text: secretGoal,
    trigger_signal: "human_replied",
    project_summary: summary,
  };
  const expectedSummaryText = JSON.stringify(JSON.parse(stableJsonStringify(summary)), null, 2);
  const dispatchedPrompt = `项目目标：${secretGoal}\n\n\`\`\`json\n${expectedSummaryText}\n\`\`\`\n${secretToken}`;

  const audit = buildDashboardSummaryAudit({
    window,
    canReadTasks: true,
    canReadFindings: true,
    rows: [
      makeRow({
        job_id: "11111111-1111-4111-8111-111111111101",
        payload_json: { ...payload, dispatched_prompt: dispatchedPrompt },
        ledger_requests: 2,
        ledger_settled: 2,
        ledger_settled_input_tokens: 4200,
        ledger_settled_cache_read_input_tokens: 1000,
        ledger_settled_cache_creation_input_tokens: 200,
        ledger_settled_output_tokens: 300,
        ledger_settled_total_tokens: 4500,
        ledger_first_observed_at: "2026-12-28T10:01:05.000Z",
      }),
      makeRow({
        job_id: "11111111-1111-4111-8111-111111111102",
        payload_json: { ...payload, dispatched_prompt: dispatchedPrompt },
        ledger_requests: 2,
        ledger_settled: 1,
        ledger_unknown: 1,
        ledger_settled_input_tokens: 900,
        ledger_settled_output_tokens: 100,
        ledger_settled_total_tokens: 1000,
        ledger_first_observed_at: "2026-12-28T11:01:05.000Z",
      }),
      makeRow({
        job_id: "11111111-1111-4111-8111-111111111103",
        payload_json: {},
        ledger_requests: 1,
        ledger_not_reported: 1,
        ledger_first_observed_at: "2026-12-28T12:01:05.000Z",
      }),
      makeRow({
        job_id: "11111111-1111-4111-8111-111111111104",
        job_started_at: null,
        job_finished_at: null,
        payload_json: {},
        ledger_requests: 0,
      }),
    ],
  });

  assert.equal(audit.read_only, true);
  assert.equal(audit.run_details_visible, true);
  assert.equal(audit.runs.length, 4);

  const byId = new Map(audit.runs.map((r) => [r.job_id, r]));
  const complete = byId.get("11111111-1111-4111-8111-111111111101")!;
  assert.equal(complete.request_input.status, "recorded");
  assert.equal(complete.request_input.bytes, Buffer.byteLength(dispatchedPrompt, "utf8"));
  assert.equal(complete.request_input.chars, dispatchedPrompt.length);
  assert.equal(complete.summary_size.status, "recorded");
  assert.equal(complete.summary_size.basis, "reserialized_persisted_project_summary");
  assert.equal(complete.summary_size.bytes, Buffer.byteLength(expectedSummaryText, "utf8"));
  assert.equal(complete.provider_usage.status, "complete");
  assert.equal(complete.provider_usage.input_tokens, 4200);
  assert.deepEqual(complete.provider_cost, {
    status: "unavailable",
    amount_usd: null,
    currency: null,
    basis: "provider_cost_not_recorded",
  });
  assert.equal(complete.integrity.status, "complete");
  assert.deepEqual(complete.integrity.flags, []);

  const partial = byId.get("11111111-1111-4111-8111-111111111102")!;
  assert.equal(partial.provider_usage.status, "partial");
  assert.equal(partial.provider_usage.input_tokens, 900);
  assert.equal(partial.integrity.status, "incomplete");
  assert.ok(partial.integrity.flags.some((f) => f.category === "omitted" && f.code === "usage_unknown"));

  const unknownRun = byId.get("11111111-1111-4111-8111-111111111103")!;
  assert.equal(unknownRun.request_input.status, "unavailable");
  assert.equal(unknownRun.request_input.bytes, null);
  assert.equal(unknownRun.summary_size.status, "unavailable");
  assert.equal(unknownRun.summary_size.bytes, null);
  assert.equal(unknownRun.provider_usage.status, "unknown");
  assert.equal(unknownRun.provider_usage.input_tokens, null);
  assert.equal(unknownRun.provider_usage.total_tokens, null);

  const unavailableRun = byId.get("11111111-1111-4111-8111-111111111104")!;
  assert.equal(unavailableRun.provider_usage.status, "unavailable");
  assert.equal(unavailableRun.provider_usage.input_tokens, null);
  assert.equal(unavailableRun.provider_usage.total_tokens, null);

  // 确保任何原始正文或凭据都不会泄露到审计响应中。
  const serialized = JSON.stringify(audit);
  for (const forbidden of [secretToken, secretGoal, secretCanvasTitle, secretFindingTitle, secretMessageBody]) {
    assert.equal(serialized.includes(forbidden), false, `response leaked ${forbidden}`);
  }
});

test("#1967 覆盖全部截断、遗漏、陈旧与失败完整性标识，并按北京时间日历日与项目汇总", () => {
  const window = resolveUsageWindow({ period: "week", now: NOW }) as UsageWindow;
  const audit = buildDashboardSummaryAudit({
    window,
    canReadTasks: true,
    canReadFindings: true,
    rows: [
      makeRow({
        job_id: "22222222-2222-4222-8222-222222222201",
        project_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        project_name: "移动客户端",
        job_status: "failed",
        decision_outcome: "rejected_preflight",
        decision_reason_code: "stale_state_fingerprint",
        job_started_at: "2026-12-27T15:59:59.000Z", // 北京时间 2026-12-27 23:59:59
        ledger_requests: 1,
        ledger_unknown: 1,
        ledger_gateway_error: 1,
        missing_ledger_effects: 1,
        payload_json: {
          project_summary: {
            slots: {
              running_count: 35,
              waiting_human_count: 12,
              idle_count: 0,
              completed_count: 0,
              failed_count: 0,
              paused_count: 0,
              scheduled_count: 0,
            },
            canvases: [{ canvas_id: "c1" }],
            waiting_human_tasks: [{ canvas_id: "w1" }],
            goal_messages: [{ body: "x".repeat(1200) }],
            findings_summary: { truncated: true },
            recent_confirmed_findings: [{ id: "f1" }],
            recent_decisions: [{ reason_detail: "d".repeat(180) }],
          },
          runtime_evidence: {
            graph_truncated: true,
          },
        },
      }),
      makeRow({
        job_id: "22222222-2222-4222-8222-222222222202",
        project_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        project_name: "核心网关",
        decision_reason_code: "stale_goal_revision",
        job_started_at: "2026-12-27T16:00:00.000Z", // 北京时间 2026-12-28 00:00:00
        ledger_requests: 0,
        payload_json: {
          dispatched_prompt: "prompt-only",
        },
      }),
    ],
  });

  const first = audit.runs.find((r) => r.job_id.endsWith("2201"))!;
  const codes = new Set(first.integrity.flags.map((f) => f.code));
  for (const expected of [
    "summary_findings_truncated",
    "summary_canvases_truncated",
    "summary_waiting_human_truncated",
    "summary_message_body_truncated",
    "summary_decision_detail_truncated",
    "runtime_context_truncated",
    "request_input_missing",
    "usage_unknown",
    "usage_ledger_missing",
    "stale_state_fingerprint",
    "job_failed",
    "decision_failed",
    "gateway_error",
  ]) {
    assert.ok(codes.has(expected as never), `missing integrity flag: ${expected}`);
  }
  assert.equal(first.integrity.status, "failed");

  // 具备 findings:read 时，发现分段 count 与字节均可返回。
  const findingsSection = first.summary_size.sections.find((s) => s.key === "findings_summary");
  const recentFindingsSection = first.summary_size.sections.find((s) => s.key === "recent_confirmed_findings");
  assert.equal(findingsSection?.count, 1);
  assert.ok((findingsSection?.bytes ?? 0) > 0);
  assert.equal(recentFindingsSection?.count, 1);
  assert.ok((recentFindingsSection?.bytes ?? 0) > 0);

  // 北京时间跨日切分验证。
  const day27 = audit.series.find((d) => d.date === "2026-12-27")!;
  const day28 = audit.series.find((d) => d.date === "2026-12-28")!;
  assert.equal(day27.runs, 1);
  assert.equal(day27.provider_usage.input_tokens, null);
  assert.equal(day28.runs, 1);
  assert.equal(day28.summary_size.max_bytes, null);
  assert.equal(day28.summary_size.total_bytes, null);
  assert.equal(audit.projects.length, 2);
});

test("#1967 缺少 tasks:read 时仅返回聚合统计，不返回单次 job_id 或运行明细", () => {
  const window = resolveUsageWindow({ period: "week", now: NOW }) as UsageWindow;
  const audit = buildDashboardSummaryAudit({
    window,
    canReadTasks: false,
    canReadFindings: false,
    rows: [makeRow({ job_id: "33333333-3333-4333-8333-333333333399" })],
  });
  assert.equal(audit.run_details_visible, false);
  assert.deepEqual(audit.runs, []);
  assert.equal(audit.totals.runs, 1);
  assert.equal(JSON.stringify(audit).includes("33333333-3333-4333-8333-333333333399"), false);
});

test("#1967 撤销 findings:read 后隐藏发现分段字节与 summary_findings_truncated，且仅保留明确允许的聚合指标", () => {
  const window = resolveUsageWindow({ period: "week", now: NOW }) as UsageWindow;
  const row = makeRow({
    job_id: "44444444-4444-4444-8444-444444444401",
    ledger_requests: 1,
    ledger_settled: 1,
    ledger_settled_input_tokens: 1200,
    ledger_settled_output_tokens: 200,
    ledger_settled_total_tokens: 1400,
    ledger_first_observed_at: "2026-12-28T10:01:05.000Z",
    payload_json: {
      dispatched_prompt: "persisted prompt text",
      project_summary: {
        slots: {
          running_count: 1,
          waiting_human_count: 0,
          idle_count: 0,
          completed_count: 0,
          failed_count: 0,
          paused_count: 0,
          scheduled_count: 0,
        },
        canvases: [{ canvas_id: "c1" }],
        findings_summary: { confirmed_distinct_clusters: 25, truncated: true },
        recent_confirmed_findings: [{ id: "f1" }],
      },
    },
  });

  // 1) 具有 findings:read 时，可见发现分段与 summary_findings_truncated。
  const withFindings = buildDashboardSummaryAudit({
    window,
    canReadTasks: true,
    canReadFindings: true,
    rows: [row],
  });
  const authRun = withFindings.runs[0]!;
  assert.ok(authRun.summary_size.sections.some((s) => s.key === "findings_summary" && s.bytes > 0));
  assert.ok(authRun.summary_size.sections.some((s) => s.key === "recent_confirmed_findings" && s.bytes > 0));
  assert.ok(authRun.integrity.flags.some((f) => f.code === "summary_findings_truncated"));
  assert.equal(withFindings.totals.integrity_counts.truncated_runs, 1);

  // 2) 撤销 findings:read（保留 tasks:read）：完全移除发现分段与截断标记，聚合截断计数也为 0。
  const withoutFindings = buildDashboardSummaryAudit({
    window,
    canReadTasks: true,
    canReadFindings: false,
    rows: [row],
  });
  const restrictedRun = withoutFindings.runs[0]!;
  assert.deepEqual(
    restrictedRun.summary_size.sections.map((s) => s.key),
    ["canvases"],
  );
  assert.equal(restrictedRun.integrity.flags.some((f) => f.code === "summary_findings_truncated"), false);
  assert.equal(restrictedRun.integrity.status, "complete");
  assert.equal(withoutFindings.totals.integrity_counts.truncated_runs, 0);
  assert.equal(withoutFindings.projects[0]?.integrity_counts.truncated_runs, 0);
  const restrictedDay = withoutFindings.series.find((d) => d.date === "2026-12-28")!;
  assert.equal(restrictedDay.integrity_counts.truncated_runs, 0);
  // 明确允许的聚合指标保持不变。
  assert.equal(withoutFindings.totals.runs, 1);
  assert.equal(withoutFindings.totals.request_input.max_bytes, Buffer.byteLength("persisted prompt text", "utf8"));
  assert.equal(withoutFindings.totals.summary_size.max_bytes, authRun.summary_size.bytes);
  assert.equal(withoutFindings.totals.provider_usage.input_tokens, 1200);
  assert.equal(withoutFindings.totals.provider_cost.status, "unavailable");
  const restrictedJson = JSON.stringify(withoutFindings);
  for (const forbidden of ["findings_summary", "recent_confirmed_findings", "summary_findings_truncated"]) {
    assert.equal(restrictedJson.includes(forbidden), false, `revoked findings:read leaked ${forbidden}`);
  }

  // 3) 同时缺少 tasks:read 与 findings:read：仅返回允许的聚合指标，不泄露任何发现信息或 job_id。
  const aggregateOnly = buildDashboardSummaryAudit({
    window,
    canReadTasks: false,
    canReadFindings: false,
    rows: [row],
  });
  assert.equal(aggregateOnly.run_details_visible, false);
  assert.deepEqual(aggregateOnly.runs, []);
  assert.equal(aggregateOnly.totals.integrity_counts.truncated_runs, 0);
  const aggregateJson = JSON.stringify(aggregateOnly);
  for (const forbidden of ["findings_summary", "recent_confirmed_findings", "summary_findings_truncated", row.job_id]) {
    assert.equal(aggregateJson.includes(forbidden), false, `aggregate-only leaked ${forbidden}`);
  }
});
