import assert from "node:assert/strict";
import test from "node:test";
import type { DashboardOps } from "./api";
import { resolveVulnologyInterceptSummary } from "./components/dashboard/dashboard-finding-slice";

function makeOps(vulnology?: NonNullable<DashboardOps["findings"]["vulnology"]>): DashboardOps {
  return {
    generated_at: "2026-12-26T00:00:00.000Z",
    calendar_timezone: "Asia/Shanghai",
    query_planes: { snapshot: "current", throughput: "history" },
    totals: { projects: 1, tasks: 1, jobs: 2, findings: 3 },
    findings: {
      severity: [],
      disposition: [],
      verify_status: [],
      open_high_risk: { total: 0, truncated: false, limit: 20, items: [] },
      coverage: { projects_with_findings: 1, projects: 1, tasks_with_findings: 1, tasks: 1 },
      ...(vulnology ? { vulnology } : {}),
    },
    jobs: {
      statuses: [],
      throughput: {
        window: "last_7d",
        timezone: "Asia/Shanghai",
        finished: 0,
        succeeded: 0,
        failed: 0,
        cancelled: 0,
        success_rate: null,
      },
      duration: { count: 0, avg_ms: null, p50_ms: null, p95_ms: null },
      by_role: [],
      concurrency: { active: 0, waiting_human: 0, global_cap: null, utilization: null },
      failure_reasons: [],
      manual_recovery: { manual_rerun: 0, recovered: 0, ratio: null },
    },
  };
}

test("resolveVulnologyInterceptSummary 在空态或零核验时返回 null", () => {
  assert.equal(resolveVulnologyInterceptSummary(null), null);
  assert.equal(resolveVulnologyInterceptSummary(makeOps()), null);
  assert.equal(
    resolveVulnologyInterceptSummary(
      makeOps({ total: 0, proved: 0, rejected: 0, deduction_only: 0, unavailable: 0, would_block: 0, blocking: 0 }),
    ),
    null,
  );
});

test("resolveVulnologyInterceptSummary 正确区分阻断拦截、观察待拦与已证统计", () => {
  const blocked = resolveVulnologyInterceptSummary(
    makeOps({ total: 8, proved: 5, rejected: 2, deduction_only: 1, unavailable: 0, would_block: 2, blocking: 2 }),
  );
  assert.ok(blocked);
  assert.equal(blocked.badgeText, "形式化拦截 2");
  assert.match(blocked.tooltip, /形式化核验 8/);
  assert.match(blocked.tooltip, /已证 5/);
  assert.match(blocked.tooltip, /已拦截 2/);

  const advisory = resolveVulnologyInterceptSummary(
    makeOps({ total: 4, proved: 2, rejected: 1, deduction_only: 0, unavailable: 1, would_block: 1, blocking: 0 }),
  );
  assert.ok(advisory);
  assert.equal(advisory.badgeText, "观察待拦 1");
  assert.match(advisory.tooltip, /不可用 1/);

  const proved = resolveVulnologyInterceptSummary(
    makeOps({ total: 3, proved: 3, rejected: 0, deduction_only: 0, unavailable: 0, would_block: 0, blocking: 0 }),
  );
  assert.ok(proved);
  assert.equal(proved.badgeText, "形式化已证 3");
});
