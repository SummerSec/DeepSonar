import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { RuntimeProcessEvidenceView } from "./RuntimeProcessEvidence";
import { GatewayStreamDiagnosticView, type GatewayStreamFailureDiagnostic } from "./GatewayStreamDiagnosticView";
import { projectJobActions } from "./task-workbench/task-actions";
import { RepairFeedbackPanel } from "./task-workbench/RepairFeedbackPanel";
import { DeviceBindingView, type DeviceBinding } from "./DeviceBindingView";

const sourceRoot = path.resolve(import.meta.dirname);
const panel = readFileSync(path.join(sourceRoot, "JobDetailPanel.tsx"), "utf8");
const workspace = readFileSync(path.join(sourceRoot, "LiveTerminalWorkspace.tsx"), "utf8");
const markdown = readFileSync(path.join(sourceRoot, "MarkdownView.tsx"), "utf8");

const unbound: DeviceBinding = {
  state: "not_declared", reason: "本次运行未声明设备需求", role_matched: false,
  snapshot_requirement: null, canvas_requirement: null, attempts: [], leases: [],
  attempts_truncated: false, leases_truncated: false, lease_count: 0,
};

test("未绑定、未领取、角色不适用与缺失诊断分别呈现", () => {
  const render = (binding?: DeviceBinding) => renderToStaticMarkup(createElement(DeviceBindingView, { binding }));
  assert.match(panel, /<DeviceBindingView binding=\{detail.device_binding\} \/>/);
  assert.equal(render(), "");
  assert.match(render(unbound), /未绑定设备（未声明需求）/);
  const declared = { ...unbound, state: "not_attempted" as const, canvas_requirement: { transport: "hdc" } };
  assert.match(render(declared), /运行快照未包含画布需求/);
  const frozen = { ...declared, snapshot_requirement: declared.canvas_requirement };
  assert.match(render(frozen), /当前角色无需设备/);
  assert.match(render({ ...frozen, role_matched: true }), /尚未记录到租约申请/);
  assert.match(render({ ...frozen, state: "not_applying" }), /当前角色无需设备/);
});

test("设备诊断只展示分类原因，截断的租约列表不改变历史分档", () => {
  const binding: DeviceBinding = {
    ...unbound, snapshot_requirement: { transport: "hdc" }, role_matched: true,
    state: "attempted_no_lease", attempts_truncated: true, leases_truncated: true, lease_count: 33,
    attempts: [
      { attempt_id: "d", attempt_no: 4, state: "attempted_no_lease", reason: "尚无记录", failure_reason: null, recovery: null },
      { attempt_id: "c", attempt_no: 3, state: "lease_unrecorded", reason: "无法确认是否申请", failure_reason: "task_contract_blocked", recovery: "unknown" },
      { attempt_id: "b", attempt_no: 2, state: "acquire_failed", reason: "申请被拒", failure_reason: "device_not_authorized", recovery: "manual_rerun" },
      { attempt_id: "a", attempt_no: 1, state: "lease_recorded_unverified", reason: "已记录租约", failure_reason: "context_window_exceeded", recovery: "auto_retry" },
    ],
    leases: [{ attempt_id: null, device_key: "emulator", rig_id: "lab", state: "released" }],
  };
  const props = { binding, attempts: [
    { id: "c", error: "资产准备错误" },
    { id: "b", error: "DatabaseError: INTERNAL_DB_DIAGNOSTIC" },
  ] };
  const html = renderToStaticMarkup(createElement(DeviceBindingView, props));
  assert.match(html, /<summary[^>]*>设备绑定 · 本次执行暂无租约记录/);
  assert.match(html, /第 3 次执行 · 未记录租约申请结果.*?无法确认是否申请.*?任务条件未满足 · 恢复方式未确认/);
  assert.match(html, /申请被拒.*?设备未授权 · 人工重跑/);
  assert.match(html, /第 2 次执行 · 设备租约申请失败<\/strong><p>申请被拒<\/p>/);
  assert.doesNotMatch(html, /资产准备错误|DatabaseError|INTERNAL_DB_DIAGNOSTIC/);
  assert.match(html, /第 1 次执行 · 已记录租约，连接未验证.*?模型上下文超出上限 · 自动重试/);
  const unmatched = renderToStaticMarkup(createElement(DeviceBindingView, { binding: {
    ...binding, role_matched: false, state: "not_applying", leases: [], lease_count: 0,
    attempts: [{ attempt_id: "e", attempt_no: 1, state: "not_applying", reason: "角色不在设备需求范围内",
      failure_reason: "reaper_inflight_tool_stalled", recovery: "none" }],
  } }));
  assert.match(unmatched, /角色不在设备需求范围内.*?工具执行长时间没有进展 · 尚未记录到后续执行/);
  assert.doesNotMatch(unmatched, /租约申请失败|连接失败/);
  assert.match(html, /执行归属未知 · lab \/ emulator · 已释放/);
  assert.match(html, /最近 4 次执行/);
  assert.match(html, /共 33 条租约，仅显示最近 1 条/);
});

test("process cleanup evidence renders distinct results and the recovery boundary", () => {
  const html = renderToStaticMarkup(createElement(RuntimeProcessEvidenceView, { rows: [{
    audit_id: "1", observed_at: "2026-11-19T00:00:00.000Z", observation: {
      attempt_id: "attempt", sandbox_id: "sandbox", process_id: "process", termination: "host_kill",
      host_kill_caller: "terminal_result", exit_code: null, cleanup: { outcome: "http_error", http_status: 503 },
    }, sandbox_cleanup: { outcome: "timeout", automatic_recovery: "not_delivered" },
  }] }));
  assert.match(html, /正常结果收尾/); assert.match(html, /HTTP 拒绝/); assert.match(html, /503/);
  assert.match(html, /超时，结果未知/); assert.match(html, /自动恢复整个任务尚未交付/);
  assert.match(panel, /RuntimeProcessEvidenceView rows=\{detail.process_diagnostics\}/);
});

test("网关流失败诊断在详情页区分上游报错、流截断、非法 JSON 与未知，并保留脱敏边界", () => {
  const render = (diagnostic?: GatewayStreamFailureDiagnostic | null) =>
    renderToStaticMarkup(createElement(GatewayStreamDiagnosticView, { diagnostic }));
  assert.match(panel, /<GatewayStreamDiagnosticView diagnostic=\{detail\.gateway_stream_diagnostic\} \/>/);
  assert.equal(render(null), "");
  assert.equal(render(undefined), "");

  const base: GatewayStreamFailureDiagnostic = {
    match_status: "matched",
    attempt_id: "00000000-0000-4000-8000-000000000001",
    effect_id: "gateway_model_request:tok:1",
    request_no: 7,
    workload: "main",
    http_status: 200,
    gateway_reason: "upstream_error",
    category: "upstream_error",
    protocol: "responses",
    sse: true,
    observed_bytes: 256,
    scanned_frames: 3,
    final_usage_seen: false,
    stopped_early: true,
    effect_status: "settled",
    ledger_settlement_status: "not_reported",
    client_error_category: "malformed_sse_json",
    observed_at: "2026-12-17T08:00:00.000Z",
  };

  const repair = (gatewayDiagnostic: GatewayStreamFailureDiagnostic | null, error = "malformed server-sent event JSON") => {
    const result = projectJobActions({ job: { id: "failed", status: "failed", error, execution_state: {
      authority: "scheduler", status: "failed", allowed_actions: ["request_recovery"], blocker: null,
    } }, effects: [], gatewayDiagnostic });
    assert.equal(result.repair?.category, "transient_retryable", "diagnostics never grant or revoke recovery");
    return renderToStaticMarkup(createElement(RepairFeedbackPanel, { feedback: result.repair! }));
  };
  const queue = { ...base, category: "upstream_queue_reported" as const, http_status: 406, client_error_category: "runner_error" as const };
  const privateText = "DevEco Code: synthetic-private in position 4 of the queue. (HTTP 406)";
  assert.match(render(queue), /上游提示排队，执行情况未知/);
  assert.match(repair(queue, privateText), /是否已执行或计费仍未知/);
  assert.match(repair({ ...queue, category: "upstream_error" }, privateText), /收到 HTTP 406 拒绝，未确认排队/);
  assert.match(repair(null, privateText), /客户端提示模型排队/);
  assert.doesNotMatch(repair(queue, privateText) + repair(null, privateText), /synthetic-private/);
  const dshError = "DSH: Error reading response: malformed server-sent event JSON.";
  for (const message of [repair(base), repair(base, dshError), repair(null, dshError)]) {
    assert.match(message, /客户端无法解析模型返回的数据流/);
    assert.doesNotMatch(message, /Pi 无法解析/);
  }
  assert.match(repair(base), /末次主请求中记录到上游报错/);
  assert.match(repair({ ...base, category: "stream_truncated" }), /响应提前结束/);
  assert.match(repair({ ...base, category: "malformed_json" }), /无效 JSON/);
  assert.match(repair({ ...base, match_status: "unknown" }), /没有可确认的对应原因/);
  assert.match(repair({ ...base, workload: "observational_memory" }), /没有可确认的对应原因/);
  const upstreamHtml = render(base);
  assert.match(upstreamHtml, /末次主请求/);
  assert.match(upstreamHtml, /网关流诊断 · 上游报错（upstream_error）/);
  assert.match(upstreamHtml, /客户端 SSE JSON 解析失败/);
  assert.match(upstreamHtml, /观测 256 字节 · 扫描 3 帧/);

  const truncatedHtml = render({ ...base, gateway_reason: "truncated", category: "stream_truncated", workload: "observational_memory", client_error_category: "compaction_failed" });
  assert.match(truncatedHtml, /网关流诊断 · 流截断（truncated）/);
  assert.match(truncatedHtml, /观察记忆/);
  assert.doesNotMatch(truncatedHtml, /末次主请求/);
  assert.match(truncatedHtml, /客户端上下文压缩失败/);

  const malformedHtml = render({ ...base, gateway_reason: "invalid_json", category: "malformed_json" });
  assert.match(malformedHtml, /网关流诊断 · 非法 JSON（invalid_json）/);

  const ambiguousHtml = render({
    ...base,
    match_status: "unknown",
    gateway_reason: "unknown",
    category: "unknown",
    request_no: null,
    workload: "unknown",
    http_status: null,
    protocol: null,
    sse: null,
    observed_bytes: null,
    scanned_frames: null,
    final_usage_seen: null,
    stopped_early: null,
    observed_at: null,
    unmatched_reason: "ambiguous_gateway_diagnostic",
  });
  assert.match(ambiguousHtml, /网关流诊断 · 未知（unknown）/);
  assert.match(ambiguousHtml, /末次主请求的身份或网关诊断记录存在冲突/);
  assert.match(ambiguousHtml, /不挪用其他请求的诊断原因/);

  // 唯一同身份匹配但缺计数与布尔标记时，必须显示「未记录」，不得误显示为 0 或「扫描至流结束」
  const missingFlagsHtml = render({
    ...base,
    gateway_reason: "truncated",
    category: "stream_truncated",
    protocol: null,
    sse: null,
    observed_bytes: null,
    scanned_frames: null,
    final_usage_seen: null,
    stopped_early: null,
  });
  assert.match(missingFlagsHtml, /协议：未记录/);
  assert.match(missingFlagsHtml, /观测字节未记录/);
  assert.match(missingFlagsHtml, /扫描帧数未记录/);
  assert.match(missingFlagsHtml, /终态用量未记录/);
  assert.match(missingFlagsHtml, /扫描停止状态未记录/);
  assert.doesNotMatch(missingFlagsHtml, /扫描至流结束|终态用量未观测|观测 0 字节|扫描 0 帧/);
});

test("job detail Escape closes the drawer via MotionDrawerShell and defers to a nested confirmation", () => {
  const primitives = readFileSync(new URL("./components/interactions/ActionPrimitives.tsx", import.meta.url), "utf8");
  assert.match(panel, /<MotionDrawerShell[\s\S]*onClose=\{onClose\}/);
  assert.doesNotMatch(panel, /window\.addEventListener\("keydown", onKeyDown\)/);
  assert.match(primitives, /ownsDrawerEscape\(event, dialogRef\.current\)/);
  assert.match(primitives, /window\.addEventListener\("keydown", onKeyDown\)/);
});

test("live terminal is an explicit, permission-gated mount", () => {
  assert.match(workspace, /useState\(false\)/);
  assert.match(workspace, /desktop && canOpenTerminal && desktopTerminalOpen/);
  assert.match(workspace, /aria-label="打开终端"/);
  assert.match(workspace, /aria-label="关闭终端"/);
  assert.match(workspace, /mobileView === "terminal" && canOpenTerminal/);
  assert.match(workspace, /该 CLI 暂不支持交互终端/);
  assert.doesNotMatch(workspace, /mobileView === "stream" \? "" : "hidden"/);
  assert.doesNotMatch(workspace, /mobileView === "terminal" \? "" : "hidden"/);
});

test("changing jobs resets terminal state and tears down the previous terminal", () => {
  assert.match(workspace, /const \[terminalJobId, setTerminalJobId\] = useState\(jobId\)/);
  assert.match(workspace, /setDesktopTerminalOpen\(false\);[\s\S]*?setMobileView\("stream"\);[\s\S]*?setTerminalJobId\(jobId\);[\s\S]*?\}, \[jobId\]\)/);
  assert.match(workspace, /desktop && canOpenTerminal && desktopTerminalOpen && terminalJobId === jobId/);
  assert.match(workspace, /mobileView === "terminal" && canOpenTerminal && terminalJobId === jobId/);
  assert.match(workspace, /<TerminalPanel key=\{jobId\}/);
});

test("job result human messages default collapsed through the shared list", () => {
  assert.match(panel, /<HumanMessageList/);
  assert.match(panel, /expandedIds=\{expandedMessageIds\}/);
  assert.doesNotMatch(panel, /human-message-detail-section" aria-label="人工消息"/);
});

test("results keep one vertical scroller while Markdown remains fully visible", () => {
  const resultStart = panel.indexOf('tab === "result"');
  const liveStart = panel.indexOf('tab === "live"', resultStart);
  const scrollStart = panel.indexOf("overflow-x-hidden overflow-y-auto");
  assert.ok(resultStart >= 0 && scrollStart >= 0 && liveStart > resultStart);
  const result = panel.slice(scrollStart, liveStart);
  assert.equal((result.match(/overflow-y-auto/g) ?? []).length, 1);
  assert.doesNotMatch(result, /max-h-\[40vh\]\s+overflow-y-auto/);
  assert.match(result, /MarkdownView markdown=\{dispatchPrompt\} scrollable=\{false\}/);
  assert.match(result, /MarkdownView markdown=\{runSummary\} scrollable=\{false\}/);
  assert.doesNotMatch(result, /navigator\.clipboard\?\.writeText\(dispatchPrompt\)/);
  assert.match(panel, /detail\.dispatched_prompt/);
  assert.match(panel, /extractDispatchPrompt\(detail\.job\.type, detail\.job\.payload_json\)/);
  assert.match(panel, /没有可展示的下发 prompt/);
  assert.doesNotMatch(panel, /未找到冻结的下发 prompt/);
  assert.match(markdown, /scrollable = true/);
  assert.match(markdown, /scrollable \? "max-h-\[65vh\] overflow-auto" : "overflow-visible"/);
});

test("运行详情展示有界上下文诊断，而不读取原始 prompt", () => {
  assert.match(panel, /上下文生命周期/);
  assert.match(panel, /context_diagnostics/);
  assert.match(panel, /压缩观测/);
  assert.match(panel, /transform_chain_digest/);
  assert.doesNotMatch(panel, /runtime_context\.prompt/);
});

test("Session 页可切换并下载所选归档", () => {
  assert.match(panel, /api\.jobSession\(jobId, \{ path \}\)/);
  assert.match(panel, /artifacts=\{session\.artifacts \?\? \[session\.meta\]\}/);
  assert.match(panel, /onSelectArtifact=/);
  assert.match(panel, /path: session\.meta\.path/);
  assert.match(panel, /sessionSelectReq/);
  assert.match(panel, /if \(req !== sessionSelectReq\.current\) return/);
});

test("运行详情把错误投影为 RepairFeedback，未知效果不提供无条件重试", () => {
  assert.match(panel, /RepairFeedbackPanel/);
  assert.match(panel, /projectJobActions/);
  assert.match(panel, /allowJobRetry/);
  assert.match(panel, /terminalAllowed && detail\?\.job\.execution_state/);
  assert.match(panel, /repairRecoveryActions/);
  assert.match(panel, /recoveryActions=\{repairRecoveryActions\}/);
  assert.match(panel, /使用原配置重新执行/);
  assert.match(panel, /RESUMABLE\.has\(detail\.job\.status\) && allowJobRetry/);
});

test("运行详情展示 Attempt、外部效果、投递和用量摘要，并分列阻塞效果与待核实用量", () => {
  assert.match(panel, /执行账本/);
  assert.match(panel, /latestAttempt/);
  assert.match(panel, /splitJobUnsettledEffects/);
  assert.match(panel, /<EffectReconciliationView/);
  assert.match(panel, /deliveryCounts/);
  assert.match(panel, /<JobUsageLedgerView usage=\{detail\.usage\}/);
  const ledger = readFileSync(new URL("./UsageLedgerBoard.tsx", import.meta.url), "utf8");
  assert.match(ledger, /input_tokens/);
  assert.match(ledger, /output_tokens/);
  assert.match(ledger, /total_tokens/);
  assert.match(panel, /gatewayUsage=\{detail\.usage\}/);
  const recon = readFileSync(new URL("./components/EffectReconciliationView.tsx", import.meta.url), "utf8");
  assert.match(recon, /未决外部操作/);
  assert.match(recon, /待核实用量/);
  assert.match(recon, /人工核销/);
  assert.match(recon, /SearchableSelect/);
  assert.doesNotMatch(recon, /<select[\s>]/);
  const reportPanel = readFileSync(new URL("./ReportPanel.tsx", import.meta.url), "utf8");
  assert.match(reportPanel, /<EffectReconciliationView/);
  assert.match(reportPanel, /missing\.blocking_effects/);
  assert.match(reportPanel, /missing\.usage_awaiting_verification/);
});

test("全屏详情抽屉通过 Portal 挂到 document.body，元数据格不复用带阴影的 theme-drawer", () => {
  const factPanel = readFileSync(path.join(sourceRoot, "FactDetailPanel.tsx"), "utf8");
  const findingPanel = readFileSync(path.join(sourceRoot, "FindingDetailPanel.tsx"), "utf8");
  for (const [name, src] of [["JobDetailPanel", panel], ["FactDetailPanel", factPanel], ["FindingDetailPanel", findingPanel]] as const) {
    assert.match(src, /createPortal\(drawer,\s*document\.body\)/, `${name} must portal out of ancestor stacking contexts`);
  }
  const metaStart = panel.indexOf('["JOB ID", jobId]');
  const navStart = panel.indexOf("<nav", metaStart);
  assert.ok(metaStart >= 0 && navStart > metaStart);
  const metaBlock = panel.slice(metaStart, navStart);
  assert.doesNotMatch(metaBlock, /\btheme-drawer\b/, "metadata strip cells must not apply drawer drop shadow");
  assert.match(metaBlock, /bg-\[var\(--panel-raised\)\]/);
});

test("#2071 运行详情按组件包指纹显示准备状态，区分缺失、异常和空快照", async () => {
  const { JobComponents } = await import("./components/JobComponents");
  const schema = "deepsonar.extension-materialization/v1";
  const pack = {
    schema: "deepsonar.extension-materialization-pack/v1", image_key: "deepsonar-audit", agent_cli: "pi",
    pack_fingerprint: "sha256:" + "a".repeat(64),
    components: [{
      schema, component_id: "pi.extension.pi-web-access", type: "pi_extension", source_kind: "image_preinstall",
      source: "pi-web-access", version: "0.49.0", digest: "sha256:" + "b".repeat(64), allow_network: true,
      entry: "dist/index.js", manuals_path: "/workspace/manual.md", image_key: "deepsonar-audit", agent_cli: "pi",
    }],
  };
  const view = (value: unknown, hash: string) => renderToStaticMarkup(createElement(JobComponents, {
    pack: value, evidence: { prepared_component_pack: hash },
  }));
  assert.match(view(null, ""), /缺少快照，无法核实/);
  assert.match(view({ components: [] }, pack.pack_fingerprint), /快照格式异常，无法核实/);
  assert.match(view({ ...pack, components: [] }, ""), /没有配置扩展/);
  assert.match(view(pack, "unrelated"), /尚无准备记录/);
  const html = view(pack, pack.pack_fingerprint);
  assert.match(html, /已准备加载文件/);
  assert.match(html, /pi-web-access/);
  assert.match(html, /需要出网/);
  assert.match(html, /sha256:bbb/);
});
