import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import type { FindingDetail } from "./api";
import { projectFindingVulnology, projectFindingVulnologyPanelState } from "./finding-vulnology";
import { FindingVulnologyPanel } from "./FindingVulnologyPanel";

function makeDetail(vulnology?: Record<string, unknown>, verifyStatus = "confirmed"): FindingDetail {
  return {
    verification_control: null,
    finding: {
      id: "11111111-1111-4111-8111-111111111111",
      project_id: "22222222-2222-4222-8222-222222222222",
      canvas_id: "canvas-1",
      job_id: "33333333-3333-4333-8333-333333333333",
      title: "Sample finding",
      severity: "high",
      profile: "security.vulnerability",
      category: "memory",
      location: "src/buf.c:12",
      summary: "Confirmed finding",
      verify_status: verifyStatus,
      disposition: "open",
      disposition_note: null,
      disposition_by: null,
      disposition_at: null,
      fingerprint: "fp-1",
      tags_json: [],
      evidence_refs_json: [],
      scoring_json: null,
      created_at: "2026-12-13T00:00:00.000Z",
      updated_at: "2026-12-13T00:00:00.000Z",
      raw_json: vulnology ? { verification_state: { vulnology } } : {},
      source_job_type: "audit",
      source_job_status: "succeeded",
    } as unknown as FindingDetail["finding"],
    verification_jobs: [],
    source_events: [],
    verification_rounds: [],
    trace: {
      source: { job_id: "33333333-3333-4333-8333-333333333333", job_type: "audit", job_status: "succeeded", at: "2026-12-13T00:00:00.000Z" },
      node_ids: [],
      rounds: [],
      gaps: [],
      flow: { nodes: [], edges: [] },
    } as unknown as FindingDetail["trace"],
  };
}

async function renderPanel(detail: FindingDetail): Promise<string> {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>");
  const replacements = {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const saved = new Map(Object.keys(replacements).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(replacements)) {
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  const { createRoot } = await import("react-dom/client");
  const container = dom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    act(() => {
      root.render(createElement(FindingVulnologyPanel, { detail }));
    });
    return container.innerHTML;
  } finally {
    act(() => {
      root.unmount();
    });
    for (const [key, desc] of saved.entries()) {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else delete (globalThis as Record<string, unknown>)[key];
    }
  }
}

test("projectFindingVulnology returns null when absent or disabled and falls back to round snapshot", () => {
  assert.equal(projectFindingVulnology(makeDetail()), null);
  assert.equal(projectFindingVulnology(makeDetail({ status: "disabled" })), null);

  const fromRound = makeDetail();
  fromRound.verification_rounds = [
    {
      id: "r-1",
      attempt: 1,
      status: "succeeded",
      evidence_snapshot_json: {
        vulnology: {
          status: "proved",
          mode: "advisory",
          formal_verified: true,
          blocking: false,
          rule: "CWE-125",
          axioms: ["propext"],
        },
      },
    } as unknown as FindingDetail["verification_rounds"][number],
  ];
  const view = projectFindingVulnology(fromRound);
  assert.ok(view);
  assert.equal(view.status, "proved");
  assert.equal(view.rule, "CWE-125");
});

test("FindingVulnologyPanel renders proved, rejected, skipped_no_request, and unavailable without mutating verify_status", async () => {
  const cases: Array<{
    status: string;
    extra: Record<string, unknown>;
    expectText: RegExp;
    verifyStatus: string;
  }> = [
    {
      status: "proved",
      extra: {
        mode: "advisory",
        formal_verified: true,
        blocking: false,
        rule: "CWE-125",
        lifted_parents: ["CWE-119"],
        axioms: ["propext"],
        verified_sources: [
          { path: "src/buf.c", sha256: "a".repeat(64), start_byte: 0, end_byte: 32, byte_count: 32 },
        ],
        elapsed_ms: 4.2,
      },
      expectText: /形式化证成.*观察兼容模式.*CWE-125.*CWE-119.*propext.*src\/buf\.c/s,
      verifyStatus: "confirmed",
    },
    {
      status: "rejected",
      extra: {
        mode: "enforce",
        formal_verified: false,
        blocking: true,
        rule: "CWE-362",
        failed_gates: ["Witness.cannot_prove_safety_from_single_trace"],
        correction_hint: "不得传入 expect=\"safe\"",
      },
      expectText: /门禁未通过.*强制硬门.*已阻断确认.*Witness\.cannot_prove_safety_from_single_trace/s,
      verifyStatus: "verifying",
    },
    {
      status: "skipped_no_request",
      extra: {
        mode: "advisory",
        formal_verified: false,
        blocking: false,
        correction_hint: "请在 body_json.vulnology 中补充结构化证据块",
      },
      expectText: /未提交证明块.*观察兼容模式.*body_json\.vulnology/s,
      verifyStatus: "confirmed",
    },
    {
      status: "unavailable",
      extra: {
        mode: "advisory",
        formal_verified: false,
        blocking: false,
        reason: "Lean 4 形式化验证器暂不可用：spawn ENOENT",
        correction_hint: "平台侧 Lean 4 验证器暂不可用，属平台故障",
      },
      expectText: /验证器暂不可用.*平台提示：.*平台故障/s,
      verifyStatus: "confirmed",
    },
  ];

  for (const item of cases) {
    const detail = makeDetail({ status: item.status, ...item.extra }, item.verifyStatus);
    const html = await renderPanel(detail);
    assert.match(html, new RegExp(`data-vulnology-status="${item.status}"`));
    assert.match(html, item.expectText);
    assert.match(html, /条件可靠性边界/);
    assert.equal(detail.finding.verify_status, item.verifyStatus);
  }

  // Legacy audit record missing new provenance fields MUST keep null and never upgrade to bound
  const legacyDetail = makeDetail({
    status: "proved",
    mode: "advisory",
    formal_verified: true,
    rule: "CWE-125",
  });
  const legacyProjection = projectFindingVulnology(legacyDetail);
  assert.ok(legacyProjection);
  assert.equal(legacyProjection.independent_evidence_bound, null);
  assert.equal(legacyProjection.deduction_proved, null);
  assert.equal(legacyProjection.sources_anchored, null);
  assert.equal(legacyProjection.artifact_anchored, null);
  assert.match(await renderPanel(legacyDetail), /历史记录（未经独立绑定与锚定校验）/);

  // Explicitly distinguish unanchored deduction_only vs maker-only candidate deduction
  const unanchoredHtml = await renderPanel(
    makeDetail({
      status: "deduction_only",
      mode: "advisory",
      deduction_proved: true,
      independent_evidence_bound: true,
      sources_anchored: false,
      artifact_anchored: false,
      formal_verified: false,
      request_source: "independent_fact",
      rule: "synthetic.bounds.check",
    }),
  );
  assert.match(unanchoredHtml, /仅推导通过.*仅纯逻辑推导通过（未锚定源码）/s);

  const candidateHtml = await renderPanel(
    makeDetail({
      status: "rejected",
      mode: "advisory",
      deduction_proved: true,
      independent_evidence_bound: false,
      sources_anchored: false,
      artifact_anchored: false,
      formal_verified: false,
      request_source: "maker_finding_candidate",
      rule: "synthetic.bounds.check",
      failed_gates: ["Vulnology.independent_evidence_required"],
    }),
  );
  assert.match(candidateHtml, /仅创建方候选推导（非独立核验）/);
});

test("#1809 FindingVulnologyPanel renders not_applicable, shadow would_block, human override, and interactive override form", async () => {
  const notAppHtml = await renderPanel(
    makeDetail({
      status: "not_applicable",
      mode: "enforce",
      formal_verified: false,
      blocking: false,
      would_block: false,
      rule: "CWE-999",
    }),
  );
  assert.match(notAppHtml, /data-vulnology-status="not_applicable"/);
  assert.match(notAppHtml, /规则暂不适用.*规则暂不适用（已分级放行）/s);

  const shadowHtml = await renderPanel(
    makeDetail({
      status: "rejected",
      mode: "advisory",
      formal_verified: false,
      blocking: false,
      would_block: true,
      rule: "CWE-125",
    }),
  );
  assert.match(shadowHtml, /shadow 预拦/);

  const overriddenHtml = await renderPanel(
    makeDetail({
      status: "rejected",
      mode: "enforce",
      formal_verified: false,
      blocking: true,
      would_block: true,
      rule: "CWE-125",
      override: {
        actor_id: "operator-alice",
        reason: "人工复核确认真实漏洞",
        overridden_at: "2026-12-24T12:00:00.000Z",
        subject_revision: "rev-1",
        prior_status: "rejected",
      },
    }),
  );
  assert.match(overriddenHtml, /已阻断确认.*已记管理员复核备注.*operator-alice.*人工复核确认真实漏洞.*不绕过自动形式化\/完整性门禁.*formal_verified 仍保持 false/s);

  // Interactive admin review note form: hidden when subject_revision missing, preserves input on cancel, submits required revision
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>");
  const replacements = {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const saved = new Map(Object.keys(replacements).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(replacements)) {
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  const { createRoot } = await import("react-dom/client");
  const container = dom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const calls: Array<{ reason: string; subjectRevision: string }> = [];
  let allowCommit = false;
  const blockedWithoutRev = makeDetail({
    status: "rejected",
    mode: "enforce",
    formal_verified: false,
    blocking: true,
    would_block: true,
    rule: "CWE-125",
  });
  const blockedDetail = makeDetail({
    status: "rejected",
    mode: "enforce",
    formal_verified: false,
    blocking: true,
    would_block: true,
    rule: "CWE-125",
    subject_revision: "rev-42",
  });
  try {
    act(() => {
      root.render(
        createElement(FindingVulnologyPanel, {
          detail: blockedWithoutRev,
          onOverride: async (reason: string, subjectRevision: string) => {
            calls.push({ reason, subjectRevision });
            return allowCommit;
          },
        }),
      );
    });
    assert.equal(
      Array.from(container.querySelectorAll("button")).some((b) => b.textContent?.includes("记录管理员复核备注")),
      false,
    );

    act(() => {
      root.render(
        createElement(FindingVulnologyPanel, {
          detail: blockedDetail,
          onOverride: async (reason: string, subjectRevision: string) => {
            calls.push({ reason, subjectRevision });
            return allowCommit;
          },
        }),
      );
    });
    const openBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("记录管理员复核备注"),
    );
    assert.ok(openBtn);
    act(() => {
      openBtn.click();
    });
    const textarea = container.querySelector("textarea") as HTMLTextAreaElement | null;
    assert.ok(textarea);
    const submitBtn = () =>
      Array.from(container.querySelectorAll("button")).find((b) => b.textContent?.includes("确认记录备注"));

    // Empty submit shows inline validation error without calling handler
    await act(async () => {
      submitBtn()?.click();
    });
    assert.equal(calls.length, 0);
    assert.match(container.textContent ?? "", /请填写具体的管理员复核备注/);

    // Fill reason, click submit while confirm returns false -> preserves draft
    const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, "value")?.set;
    await act(async () => {
      setter?.call(textarea, "人工动态复现确认成立");
      textarea.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
      textarea.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    });
    await act(async () => {
      submitBtn()?.click();
    });
    assert.deepEqual(calls, [{ reason: "人工动态复现确认成立", subjectRevision: "rev-42" }]);
    assert.equal((container.querySelector("textarea") as HTMLTextAreaElement | null)?.value, "人工动态复现确认成立");

    // Confirm returns true -> closes form
    allowCommit = true;
    await act(async () => {
      submitBtn()?.click();
    });
    assert.equal(calls.length, 2);
    assert.equal(container.querySelector("textarea"), null);
  } finally {
    act(() => {
      root.unmount();
    });
    for (const [key, desc] of saved.entries()) {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else delete (globalThis as Record<string, unknown>)[key];
    }
  }
});

test("FindingVulnologyPanel renders idle states distinctly across source timing without exposing raw reason or altering projectFindingVulnology", async () => {
  const pendingDetail = makeDetail(undefined, "pending");
  assert.equal(projectFindingVulnology(pendingDetail), null);
  const pendingState = projectFindingVulnologyPanelState(pendingDetail);
  assert.equal(pendingState?.kind, "idle");
  const pendingHtml = await renderPanel(pendingDetail);
  assert.match(pendingHtml, /data-vulnology-status="not_executed"/);
  assert.match(pendingHtml, /待核验.*无审计记录/s);
  assert.doesNotMatch(pendingHtml, /记录管理员复核备注/);
  assert.equal(pendingDetail.finding.verify_status, "pending");

  const belowDetail = makeDetail(undefined, "pending");
  belowDetail.finding.raw_json = {
    verification_state: { eligibility: "below_min_verify_severity", min_verify_severity: "high" },
  };
  assert.equal(projectFindingVulnology(belowDetail), null);
  const belowHtml = await renderPanel(belowDetail);
  assert.match(belowHtml, /data-vulnology-status="not_executed"/);
  assert.match(belowHtml, /豁免自动验证.*无审计记录.*high/s);
  assert.doesNotMatch(belowHtml, /记录管理员复核备注/);
  assert.equal(belowDetail.finding.verify_status, "pending");

  const confirmedNoAudit = makeDetail(undefined, "confirmed");
  assert.equal(projectFindingVulnology(confirmedNoAudit), null);
  const confirmedHtml = await renderPanel(confirmedNoAudit);
  assert.match(confirmedHtml, /data-vulnology-status="not_executed"/);
  assert.match(confirmedHtml, /未记录.*无审计记录.*缺失历史审计不等同于从未执行/s);
  assert.doesNotMatch(confirmedHtml, /记录管理员复核备注/);
  assert.equal(confirmedNoAudit.finding.verify_status, "confirmed");

  for (const status of ["false_positive", "inconclusive", "revoked"]) {
    const detail = makeDetail(undefined, status);
    assert.equal(projectFindingVulnology(detail), null);
    const html = await renderPanel(detail);
    assert.match(html, /data-vulnology-status="not_executed"/);
    assert.match(html, /未记录.*无审计记录.*不改变既有验证或人工处置结论/s);
    assert.doesNotMatch(html, /未进入确认阶段/);
    assert.doesNotMatch(html, /记录管理员复核备注/);
    assert.equal(detail.finding.verify_status, status);
  }

  const currentDisabledDetail = makeDetail(
    { status: "disabled", reason: "internal-secret-current" },
    "confirmed",
  );
  assert.equal(projectFindingVulnology(currentDisabledDetail), null);
  const currentDisabledHtml = await renderPanel(currentDisabledDetail);
  assert.match(currentDisabledHtml, /data-vulnology-status="disabled"/);
  assert.match(currentDisabledHtml, /记录时关闭.*未启用核验.*不代表当前环境开关状态/s);
  assert.doesNotMatch(currentDisabledHtml, /当前环境未启用/);
  assert.doesNotMatch(currentDisabledHtml, /internal-secret-current/);
  assert.doesNotMatch(currentDisabledHtml, /记录管理员复核备注/);
  assert.equal(currentDisabledDetail.finding.verify_status, "confirmed");

  // 合成反例：当前无记录，但历史验证轮次为 disabled 且含内部敏感 reason
  const roundDisabledDetail = makeDetail(undefined, "confirmed");
  roundDisabledDetail.verification_rounds = [
    {
      id: "r-old-disabled",
      attempt: 1,
      status: "succeeded",
      evidence_snapshot_json: {
        vulnology: { status: "disabled", reason: "internal-secret-token" },
      },
    } as unknown as FindingDetail["verification_rounds"][number],
  ];
  assert.equal(projectFindingVulnology(roundDisabledDetail), null);
  const roundDisabledHtml = await renderPanel(roundDisabledDetail);
  assert.match(roundDisabledHtml, /data-vulnology-status="disabled"/);
  assert.match(roundDisabledHtml, /历史轮次关闭.*历史记录.*不代表当前环境开关状态/s);
  assert.doesNotMatch(roundDisabledHtml, /当前环境未启用/);
  assert.doesNotMatch(roundDisabledHtml, /internal-secret-token/);
  assert.doesNotMatch(roundDisabledHtml, /记录管理员复核备注/);
  assert.equal(roundDisabledDetail.finding.verify_status, "confirmed");
});
