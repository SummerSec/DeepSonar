import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import type { ControlCheckDiagnosis, ControlCheckDiagnosisStatus, FindingDetail } from "./api";
import { ControlCheckDiagnosisPanel, FindingControlCheckPanel } from "./ControlCheckDiagnosisPanel";
import {
  CONTROL_CHECK_EXECUTION_ASSURANCE_LABEL,
  CONTROL_CHECK_STATUS_META,
  extractFindingControlCheckEntries,
} from "./control-check-diagnosis";

function render(element: ReactElement): string {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>");
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  (globalThis as unknown as { window: unknown }).window = dom.window;
  (globalThis as unknown as { document: unknown }).document = dom.window.document;
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const container = dom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    act(() => {
      root.render(element);
    });
    return container.innerHTML;
  } finally {
    act(() => {
      root.unmount();
    });
    (globalThis as unknown as { window: unknown }).window = prevWindow;
    (globalThis as unknown as { document: unknown }).document = prevDocument;
  }
}

function makeDiagnosis(
  status: ControlCheckDiagnosisStatus,
  overrides: Partial<ControlCheckDiagnosis> = {},
): ControlCheckDiagnosis {
  const recorded = status !== "unrecorded" && status !== "legacy_unrecorded";
  return {
    mode: "observation",
    status,
    material_claim: {
      recorded,
      subject_revision: recorded ? "app@rev-1" : null,
      environment: recorded ? "isolated-sandbox" : null,
      steps: recorded ? ["执行阴性对照请求"] : [],
      expected: recorded ? "返回 HTTP 403" : null,
      actual: recorded ? "返回 HTTP 403 Forbidden" : null,
      exit_code: recorded ? 0 : null,
      expected_exit_code: recorded ? 0 : null,
      runtime_digest: recorded ? "runtime-digest-1" : null,
      artifact_refs: recorded
        ? [{ uri: "jobs/job-1/attempts/att-1/control.txt", sha256: "a".repeat(64) }]
        : [],
      limitations: [],
      claimed_outcome:
        status === "control_supports"
          ? "supports"
          : status === "control_refutes"
            ? "refutes"
            : recorded
              ? "supports"
              : null,
    },
    retained_integrity: {
      retained_bytes_verified: status === "control_supports" || status === "control_refutes",
      revision_matched: recorded ? true : null,
      distinct_from_primary: recorded ? true : null,
      claim_consistent: recorded ? true : null,
      observed_content_digests: {},
      reused_artifact_uris: [],
      reused_artifact_sha256s: [],
      error_codes: [],
      reasons: [],
    },
    execution_assurance: "not_attested",
    summary: `诊断摘要：${CONTROL_CHECK_STATUS_META[status].label}`,
    boundary_note: "观察模式只读诊断：不阻断既有确认硬门；留存字节完整与材料自洽均不等于宿主执行认证。",
    legacy_contract_version: status === "legacy_unrecorded" ? "1" : null,
    ...overrides,
  };
}

test("ControlCheckDiagnosisPanel 渲染全部五类中文状态标签、三维分栏与未获宿主执行认证提示", () => {
  const expectedLabels: Array<[ControlCheckDiagnosisStatus, string]> = [
    ["control_supports", "对照支持"],
    ["control_refutes", "对照不支持"],
    ["insufficient_evidence", "证据不足"],
    ["unrecorded", "未记录对照"],
    ["legacy_unrecorded", "历史未记录"],
  ];

  for (const [status, label] of expectedLabels) {
    const html = render(createElement(ControlCheckDiagnosisPanel, { diagnosis: makeDiagnosis(status) }));
    assert.match(html, new RegExp(`data-control-check-status="${status}"`));
    assert.match(html, /data-execution-assurance="not_attested"/);
    assert.match(html, new RegExp(label));
    assert.match(html, /材料声明/);
    assert.match(html, /留存附件完整性/);
    assert.match(html, /独立结论与执行保证/);
    assert.ok(html.includes(CONTROL_CHECK_EXECUTION_ASSURANCE_LABEL));
  }

  // 空诊断时不渲染多余噪音
  assert.equal(render(createElement(ControlCheckDiagnosisPanel, { diagnosis: null })), "");
});

test("FindingControlCheckPanel 按确认依据 Fact 展示复用拦截与版本不匹配诊断且不改写 verify_status", () => {
  const reusedDiagnosis = makeDiagnosis("insufficient_evidence", {
    retained_integrity: {
      retained_bytes_verified: true,
      revision_matched: false,
      distinct_from_primary: false,
      claim_consistent: false,
      observed_content_digests: {},
      reused_artifact_uris: ["jobs/job-1/attempts/att-1/primary.txt"],
      reused_artifact_sha256s: ["b".repeat(64)],
      error_codes: [
        "control_artifact_reused_from_primary",
        "control_revision_mismatch",
        "control_claim_contradicted",
      ],
      reasons: ["主测试与对照检查复用了同一留存附件，已拦截并归入证据不足。"],
    },
  });

  const detail = {
    finding: { verify_status: "confirmed" },
    fact_evidence_trace: {
      finding_id: "11111111-1111-4111-8111-111111111111",
      subject_revision: "app@rev-1",
      used_fact_ids: ["fact-aaaa1111", "fact-bbbb2222"],
      replay: { kind: "evidence_integrity_check" as const, ok: true, steps: [], blockers: [] },
      facts: [
        {
          ref_id: "fact-aaaa1111",
          ref_kind: "fact_node",
          exists: true,
          source: { job_id: "job-1", job_status: "succeeded", role: "test" },
          subject_revision: "app@rev-1",
          readable: true,
          error_code: null,
          error_message: null,
          execution_assurance: "not_attested" as const,
          runtime_claim_structured: true,
          retained_bytes_verified: true,
          control_check_diagnosis: reusedDiagnosis,
        },
        {
          ref_id: "fact-bbbb2222",
          ref_kind: "fact_node",
          exists: true,
          source: { job_id: "job-2", job_status: "succeeded", role: "review" },
          subject_revision: "app@rev-1",
          readable: true,
          error_code: null,
          error_message: null,
          execution_assurance: "not_attested" as const,
          runtime_claim_structured: false,
          retained_bytes_verified: false,
          control_check_diagnosis: makeDiagnosis("unrecorded"),
        },
      ],
    },
  } as unknown as FindingDetail;

  const entries = extractFindingControlCheckEntries(detail);
  assert.equal(entries.length, 2);

  const html = render(createElement(FindingControlCheckPanel, { detail }));
  assert.match(html, /data-control-check-panel="finding"/);
  assert.match(html, /2 条确认依据 Fact/);
  assert.match(html, /证据不足/);
  assert.match(html, /未记录对照/);
  assert.match(html, /主测试与对照复用同一留存附件（已拦截）/);
  assert.match(html, /对照声明修订版与冻结修订版不一致/);
  assert.match(html, /对照声明与实际结果或主测试结论矛盾/);
  assert.match(html, /存在复用（已拦截）/);
  assert.ok(html.includes(CONTROL_CHECK_EXECUTION_ASSURANCE_LABEL));
  assert.equal(detail.finding.verify_status, "confirmed");
});
