import assert from "node:assert/strict";
import test from "node:test";
import type { ProjectFindingReportItem } from "./api";
import {
  applyReportUrlState,
  partitionFindingReportsByDisposition,
  partitionReportDeliverablesByAttention,
  readReportUrlState,
  shouldAutoBypassReportFocus,
} from "./report-attention-view";
import type { ReportDeliverable } from "./report-views";

const NOW = Date.parse("2026-12-28T08:00:00.000Z");

function row(overrides: Partial<ReportDeliverable>): ReportDeliverable {
  return {
    id: overrides.id ?? "task:c1",
    kind: overrides.kind ?? "task_report",
    status: overrides.status ?? "readable",
    title: overrides.title ?? "报告",
    summary: null,
    severity: overrides.severity ?? null,
    task: { canvasId: "c1", title: "任务 1", kind: "standard", status: "active" },
    findingId: overrides.findingId ?? null,
    verifyStatus: overrides.verifyStatus ?? null,
    disposition: overrides.disposition ?? null,
    reportId: overrides.reportId ?? "r1",
    version: 1,
    evidenceSnapshotAt: overrides.evidenceSnapshotAt ?? "2026-12-27T08:00:00.000Z",
    updatedAt: overrides.updatedAt ?? "2026-12-27T08:00:00.000Z",
    generatedAt: overrides.generatedAt ?? "2026-12-27T08:00:00.000Z",
    nextActions: ["read"],
    href: "/projects/p1/tasks/c1?tab=report",
  };
}

test("#1940 partitionReportDeliverablesByAttention 永不隐藏失败/生成中/待生成/过时报告，仅收敛已处置漏洞与 7 天前历史总报告", () => {
  const result = partitionReportDeliverablesByAttention([
    row({ id: "old-failed", kind: "task_report", status: "failed", generatedAt: "2026-11-01T00:00:00.000Z", updatedAt: "2026-11-01T00:00:00.000Z" }),
    row({ id: "old-stale", kind: "task_report", status: "stale", generatedAt: "2026-11-01T00:00:00.000Z", updatedAt: "2026-11-01T00:00:00.000Z" }),
    row({ id: "gen", kind: "finding_report", status: "generating", disposition: "archived", generatedAt: "2026-12-27T00:00:00.000Z" }),
    row({ id: "pending", kind: "finding_report", status: "not_yet_generated", disposition: "open" }),
    row({ id: "f-low", kind: "finding_report", status: "readable", severity: "low", disposition: "open" }),
    row({ id: "f-crit", kind: "finding_report", status: "readable", severity: "critical", disposition: "open" }),
    row({ id: "f-archived", kind: "finding_report", status: "readable", severity: "high", disposition: "archived" }),
    row({ id: "f-fp", kind: "finding_report", status: "readable", severity: "medium", disposition: "rejected_fp" }),
    row({ id: "tr-recent", kind: "task_report", status: "readable", generatedAt: "2026-12-25T00:00:00.000Z" }),
    row({ id: "tr-old", kind: "task_report", status: "readable", generatedAt: "2026-12-10T00:00:00.000Z", updatedAt: "2026-12-10T00:00:00.000Z" }),
  ], NOW);

  assert.deepEqual(
    result.primary.map((item) => item.id),
    ["old-failed", "gen", "pending", "old-stale", "f-crit", "f-low", "tr-recent"],
  );
  assert.deepEqual(result.disposedFindings.map((item) => item.id), ["f-archived", "f-fp"]);
  assert.deepEqual(result.olderHistory.map((item) => item.id), ["tr-old"]);
  assert.equal(result.actionableCount, 4);
  assert.equal(result.foldedCount, 3);
});

test("#1940 partitionFindingReportsByDisposition 仅把 archived / rejected_fp 收敛为已处置", () => {
  const items: ProjectFindingReportItem[] = [
    { finding_id: "1", title: "Open", severity: "high", verify_status: "confirmed", disposition: "open", report: null },
    { finding_id: "2", title: "Legacy", severity: "medium", verify_status: "confirmed", report: null },
    { finding_id: "3", title: "Archived", severity: "high", verify_status: "confirmed", disposition: "archived", report: null },
    { finding_id: "4", title: "FP", severity: "low", verify_status: "confirmed", disposition: "rejected_fp", report: null },
  ];
  const partitioned = partitionFindingReportsByDisposition(items);
  assert.deepEqual(partitioned.active.map((i) => i.finding_id), ["1", "2"]);
  assert.deepEqual(partitioned.disposed.map((i) => i.finding_id), ["3", "4"]);
});

test("#1940 报告 URL 状态读写与筛选旁路规则", () => {
  const initial = new URLSearchParams("report_view=all&report_status=failed&report_kind=finding_report&report_mode=tasks&report_expanded=older_history,disposed_findings,invalid");
  const parsed = readReportUrlState(initial);
  assert.equal(parsed.viewMode, "all");
  assert.equal(parsed.statusFilter, "failed");
  assert.equal(parsed.kindFilter, "finding_report");
  assert.equal(parsed.layoutMode, "tasks");
  assert.deepEqual([...parsed.expandedBuckets].sort(), ["disposed_findings", "older_history"]);

  const cleared = applyReportUrlState(initial, {
    report_view: "focus",
    report_status: "all",
    report_kind: "all",
    report_mode: "list",
    report_expanded: new Set(),
  });
  assert.equal(cleared.toString(), "");

  assert.equal(shouldAutoBypassReportFocus({ hasDateRange: false, statusFilter: "all", kindFilter: "all", keyword: "" }), false);
  assert.equal(shouldAutoBypassReportFocus({ hasDateRange: true, statusFilter: "all", kindFilter: "all", keyword: "" }), true);
  assert.equal(shouldAutoBypassReportFocus({ hasDateRange: false, statusFilter: "readable", kindFilter: "all", keyword: "" }), true);
  assert.equal(shouldAutoBypassReportFocus({ hasDateRange: false, statusFilter: "all", kindFilter: "all", keyword: "xss" }), true);
});
