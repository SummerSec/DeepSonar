import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import Fastify from "fastify";
import {
  GlobalSkillObservabilitySummarySchema,
  RecordKnowledgeFeedbackPayload,
  SkillObservabilityDetailsSummarySchema,
  SkillObservabilitySummarySchema,
} from "@deepsonar/shared-types";
import type { Actor } from "../../auth.js";
import { feedbackValue } from "./feedback.js";
import {
  canReadProjectSkillObservability,
  computeJobSkillObservability,
  computeProjectSkillObservability,
  countSnapshotCatalogScope,
  isBusinessSkillSelector,
  isSkillCatalogAuthorized,
  readAuthorizedJobSkillObservability,
  registerSkillObservabilityRoutes,
  type ObservabilityJobInput,
  type ObservabilityUsageInput,
} from "./skill-observability.js";
import {
  formatMalformedAuditDataNote,
  isMalformedAuditAfterJson,
  readAuditRequestCount,
  summarizeMalformedAuditRows,
} from "./skill-observability-audit.js";
import {
  BUILTIN_SKILL_SOURCE_NAME,
  computeGlobalSkillObservability,
  extractCatalogEntriesFromSourceRow,
  isBrowseQueryAudit,
  resolveSkillDisplayMeta,
} from "./skill-observability-global.js";

const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);
const SNAPSHOT_AT = "2026-12-26T08:00:00.000Z";

function makeFeedback(outcome: RecordKnowledgeFeedbackPayload["outcome"], adopted?: boolean) {
  return feedbackValue(RecordKnowledgeFeedbackPayload.parse({
    usage_ref: randomUUID(),
    outcome,
    adopted,
    evidence_refs: [{ kind: "fact", ref: randomUUID(), content_hash: HASH_A }],
    next_action: outcome === "success" ? "reuse" : "reevaluate",
    reason: "按本次使用结果评价该版本",
  }));
}

function makeSnapshot(options: {
  tools?: string[];
  projectSkills?: number;
  projectMemory?: number;
  externalSources?: Array<{ module_count: number; source_synced_at?: string }>;
  catalogHash?: string;
} = {}) {
  const entries: Array<{ kind: string }> = [];
  for (let i = 0; i < (options.projectSkills ?? 0); i += 1) entries.push({ kind: "skill" });
  for (let i = 0; i < (options.projectMemory ?? 0); i += 1) entries.push({ kind: "memory" });
  return {
    platform_tools: options.tools ?? ["search_skills", "list_available_skills", "pull_skill"],
    project_knowledge_catalog: { entries },
    job_skill_catalog: {
      catalog_hash: options.catalogHash ?? "catalog-v1",
      sources: options.externalSources ?? [],
    },
  };
}

test("场景1：项目 Skill 为 0 且可信外部来源非空时，不得判定全局目录为空并区分快照与实时可读性", () => {
  const job = {
    id: randomUUID(),
    type: "explore",
    transcript_uri: "evidence://job-1",
    agent_snapshot_json: makeSnapshot({
      projectSkills: 0,
      externalSources: [
        { module_count: 5, source_synced_at: "2026-12-20T00:00:00.000Z" },
        { module_count: 7, source_synced_at: "2026-12-25T00:00:00.000Z" },
      ],
    }),
  };

  const liveReadable = computeProjectSkillObservability({
    projectId: randomUUID(),
    samplingSnapshotAt: SNAPSHOT_AT,
    filters: {},
    projectSkillCount: 0,
    projectMemoryCount: 3,
    externalSourceCount: 2,
    externalModuleCount: 12,
    liveReadable: true,
    jobs: [job],
    usages: [],
  });
  assert.equal(liveReadable.catalog_scope.project_skill_count, 0);
  assert.equal(liveReadable.catalog_scope.project_memory_count, 3);
  assert.equal(liveReadable.catalog_scope.external_source_count, 2);
  assert.equal(liveReadable.catalog_scope.external_module_count, 12);
  assert.equal(liveReadable.catalog_scope.live_readable, true);
  assert.equal(liveReadable.catalog_scope.global_catalog_empty, false);

  const liveUnknown = computeProjectSkillObservability({
    projectId: randomUUID(),
    samplingSnapshotAt: SNAPSHOT_AT,
    filters: {},
    projectSkillCount: 0,
    projectMemoryCount: 0,
    externalSourceCount: 0,
    externalModuleCount: 0,
    liveReadable: "unknown",
    jobs: [],
    usages: [],
  });
  assert.equal(liveUnknown.catalog_scope.global_catalog_empty, "unknown");

  assert.deepEqual(countSnapshotCatalogScope(job.agent_snapshot_json), {
    project_skill_count: 0,
    project_memory_count: 0,
    external_source_count: 2,
    external_module_count: 12,
    snapshot_at: "2026-12-25T00:00:00.000Z",
  });
});

test("场景2：同一 Job/Attempt/条目/摘要两次请求仅计 1 条去重记录；缺请求证据时请求次数为未知；跨执行仅增记录不增 Job", () => {
  const projectId = randomUUID();
  const jobId = randomUUID();
  const job: ObservabilityJobInput = {
    id: jobId,
    type: "explore",
    transcript_uri: "evidence://job-2",
    agent_snapshot_json: makeSnapshot({ externalSources: [{ module_count: 4 }] }),
  };
  const usages: ObservabilityUsageInput[] = [
    { job_id: jobId, attempt_id: "att-1", selector: "ext:web-recon", content_sha256: HASH_A, feedback_json: null },
    { job_id: jobId, attempt_id: "att-1", selector: "ext:web-recon", content_sha256: HASH_A, feedback_json: null },
  ];

  // 无请求级审计证据：请求次数必须为 null / "unknown"，绝不等同于去重记录数。
  const withoutEvidence = computeProjectSkillObservability({
    projectId,
    samplingSnapshotAt: SNAPSHOT_AT,
    filters: {},
    projectSkillCount: 0,
    projectMemoryCount: 0,
    externalSourceCount: 1,
    externalModuleCount: 4,
    liveReadable: true,
    jobs: [job],
    usages,
    auditEvidence: [],
  });
  assert.equal(withoutEvidence.usage_counts.business_skill_dedup_records, 1);
  assert.equal(withoutEvidence.usage_counts.business_skill_request_count, null);
  assert.equal(withoutEvidence.usage_counts.business_skill_request_count_status, "unknown");
  assert.equal(withoutEvidence.job_counts.business_skill_pulled_jobs, 1);

  // 有完整请求级审计证据 + 第二次执行：请求 2 次、去重记录 2 条、去重 Job 仍为 1 个。
  const withEvidenceAndSecondAttempt = computeProjectSkillObservability({
    projectId,
    samplingSnapshotAt: SNAPSHOT_AT,
    filters: {},
    projectSkillCount: 0,
    projectMemoryCount: 0,
    externalSourceCount: 1,
    externalModuleCount: 4,
    liveReadable: true,
    jobs: [job],
    usages: [
      ...usages,
      { job_id: jobId, attempt_id: "att-2", selector: "ext:web-recon", content_sha256: HASH_A, feedback_json: null },
    ],
    auditEvidence: [
      { job_id: jobId, action: "project_knowledge.skill_pull_requested", request_count: 2 },
    ],
  });
  assert.equal(withEvidenceAndSecondAttempt.usage_counts.business_skill_request_count, 2);
  assert.equal(withEvidenceAndSecondAttempt.usage_counts.business_skill_request_count_status, "exact");
  assert.equal(withEvidenceAndSecondAttempt.usage_counts.business_skill_dedup_records, 2);
  assert.equal(withEvidenceAndSecondAttempt.job_counts.business_skill_pulled_jobs, 1);
});

test("场景3：获授权但无使用记录时区分无匹配、被拒、失败与证据不足", () => {
  const projectId = randomUUID();
  const makeJob = (id: string): ObservabilityJobInput => ({
    id,
    type: "explore",
    transcript_uri: "evidence://present",
    agent_snapshot_json: makeSnapshot({ externalSources: [{ module_count: 2 }] }),
  });
  const noMatchJob = makeJob(randomUUID());
  const deniedJob = makeJob(randomUUID());
  const failedJob = makeJob(randomUUID());
  const onlyAuthJob = makeJob(randomUUID());

  const summary = computeProjectSkillObservability({
    projectId,
    samplingSnapshotAt: SNAPSHOT_AT,
    filters: {},
    projectSkillCount: 0,
    projectMemoryCount: 0,
    externalSourceCount: 1,
    externalModuleCount: 2,
    liveReadable: true,
    jobs: [noMatchJob, deniedJob, failedJob, onlyAuthJob],
    usages: [],
    auditEvidence: [
      { job_id: noMatchJob.id, action: "project_knowledge.skill_query_no_match" },
      { job_id: deniedJob.id, action: "project_knowledge.skill_pull_denied" },
      { job_id: failedJob.id, action: "project_knowledge.skill_pull_failed" },
    ],
  });

  assert.equal(summary.stage_breakdown.authorized_without_usage_jobs, 4);
  assert.equal(summary.stage_breakdown.query_no_match_jobs, 1);
  assert.equal(summary.stage_breakdown.pull_denied_jobs, 1);
  assert.equal(summary.stage_breakdown.pull_failed_jobs, 1);
  assert.equal(summary.stage_breakdown.evidence_insufficient_jobs, 1);

  const singleOnlyAuth = computeJobSkillObservability({
    job: onlyAuthJob,
    liveReadable: true,
    usages: [],
    auditEvidence: [],
  });
  assert.equal(singleOnlyAuth.authorized, true);
  assert.equal(singleOnlyAuth.query_status, "unknown");
  assert.equal(singleOnlyAuth.pull_status, "unknown");
  assert.equal(singleOnlyAuth.evidence_label, "证据不足");
  assert.equal(singleOnlyAuth.adoption_label, "未知");

  const singleNoMatch = computeJobSkillObservability({
    job: noMatchJob,
    liveReadable: true,
    usages: [],
    auditEvidence: [{ job_id: noMatchJob.id, action: "project_knowledge.skill_query_no_match" }],
  });
  assert.equal(singleNoMatch.query_status, "no_match");
  assert.equal(singleNoMatch.evidence_label, "查询无匹配");
});

test("场景4：服务端有记录但缺归档或缺反馈时保留未知语义，不将缺反馈记为未采用", () => {
  const job: ObservabilityJobInput = {
    id: randomUUID(),
    type: "explore",
    transcript_uri: null,
    agent_snapshot_json: makeSnapshot({ externalSources: [{ module_count: 1 }] }),
  };

  const missingBoth = computeJobSkillObservability({
    job,
    liveReadable: "unknown",
    usages: [
      { job_id: job.id, attempt_id: "att-1", selector: "ext:sqli", content_sha256: HASH_A, feedback_json: null },
    ],
    auditEvidence: [
      { job_id: job.id, action: "project_knowledge.skill_client_read_confirmed" },
    ],
  });
  assert.equal(missingBoth.pull_status, "server_returned");
  assert.equal(missingBoth.archive_present, false);
  // 缺少可读归档时不得把客户端读取判定为 confirmed。
  assert.equal(missingBoth.client_read_evidence, "unknown");
  assert.equal(missingBoth.feedback_status, "unknown");
  assert.equal(missingBoth.evidence_label, "服务端有记录");
  assert.equal(missingBoth.adoption_label, "未知");

  const recordedWithoutAdopted = computeJobSkillObservability({
    job: { ...job, transcript_uri: "evidence://present" },
    liveReadable: true,
    usages: [
      {
        job_id: job.id,
        attempt_id: "att-1",
        selector: "ext:sqli",
        content_sha256: HASH_A,
        feedback_json: makeFeedback("success"),
      },
    ],
    auditEvidence: [
      { job_id: job.id, action: "project_knowledge.skill_client_read_confirmed" },
    ],
  });
  assert.equal(recordedWithoutAdopted.client_read_evidence, "confirmed");
  assert.equal(recordedWithoutAdopted.feedback_status, "recorded");
  assert.equal(recordedWithoutAdopted.adoption_label, "未知");

  const confirmedAdopted = computeJobSkillObservability({
    job: { ...job, transcript_uri: "evidence://present" },
    liveReadable: true,
    usages: [
      {
        job_id: job.id,
        attempt_id: "att-1",
        selector: "ext:sqli",
        content_sha256: HASH_A,
        feedback_json: makeFeedback("success", true),
      },
    ],
  });
  assert.equal(confirmedAdopted.adoption_label, "已确认采用");
});

test("场景5：合成 2,067 Job / 2,056 授权 / 1,867 观察组 / 269 Memory / 1 业务 Skill 精确对账", () => {
  const projectId = randomUUID();
  const jobs: ObservabilityJobInput[] = [];
  const usages: ObservabilityUsageInput[] = [];

  for (let i = 0; i < 2067; i += 1) {
    const id = `job-${i}`;
    const hasArchive = i < 2032; // 35 个缺少归档
    const authorized = i < 2056; // 11 个未获授权
    const hasCatalog = i < 1867; // 1867 个同时获授权且冻结目录非空
    jobs.push({
      id,
      type: "explore",
      transcript_uri: hasArchive ? `evidence://${id}` : null,
      agent_snapshot_json: makeSnapshot({
        tools: authorized ? ["search_skills", "list_available_skills", "pull_skill"] : [],
        externalSources: hasCatalog ? [{ module_count: 10 }] : [],
      }),
    });
  }

  for (let i = 0; i < 269; i += 1) {
    usages.push({
      job_id: `job-${i}`,
      attempt_id: "att-1",
      selector: `project-memory:item-${i}`,
      content_sha256: HASH_B,
      feedback_json: null,
    });
  }
  usages.push({
    job_id: "job-0",
    attempt_id: "att-1",
    selector: "official:sqli-check",
    content_sha256: HASH_A,
    feedback_json: null,
  });

  const summary = computeProjectSkillObservability({
    projectId,
    samplingSnapshotAt: SNAPSHOT_AT,
    filters: { job_type: "explore" },
    projectSkillCount: 0,
    projectMemoryCount: 269,
    externalSourceCount: 1,
    externalModuleCount: 10,
    liveReadable: true,
    jobs,
    usages,
    auditEvidence: [
      { job_id: "job-0", action: "project_knowledge.builtin_instruction_read", request_count: 4 },
    ],
  });

  assert.equal(summary.job_counts.total_jobs, 2067);
  assert.equal(summary.job_counts.authorized_jobs, 2056);
  assert.equal(summary.job_counts.observed_group_jobs, 1867);
  assert.equal(summary.job_counts.observed_group_pulled_jobs, 1);
  assert.equal(summary.job_counts.business_skill_pulled_jobs, 1);
  assert.equal(summary.job_counts.observed_group_pull_rate, 1 / 1867);
  assert.equal(summary.job_counts.archive_covered_jobs, 2032);
  assert.equal(summary.job_counts.archive_missing_jobs, 35);
  assert.equal(summary.job_counts.archive_coverage_rate, 2032 / 2067);
  assert.equal(summary.usage_counts.business_skill_dedup_records, 1);
  assert.equal(summary.usage_counts.business_skill_request_count, null);
  assert.equal(summary.usage_counts.business_skill_request_count_status, "unknown");
  assert.equal(summary.usage_counts.project_memory_records, 269);
  assert.equal(summary.usage_counts.builtin_instruction_reads, 4);
  assert.equal(summary.usage_counts.business_skill_feedback_unknown, 1);
  assert.equal(summary.stage_breakdown.authorized_without_usage_jobs, 2055);
  assert.equal(summary.stage_breakdown.evidence_insufficient_jobs, 2055);
  assert.equal(summary.stage_breakdown.client_read_unknown_jobs, 1);
  assert.equal(isBusinessSkillSelector("project-memory:foo"), false);
  assert.equal(isBusinessSkillSelector("official:foo"), true);
  assert.equal(isSkillCatalogAuthorized({ platform_tools: ["pull_skill"] }), false);
  assert.equal(isSkillCatalogAuthorized({ platform_tools: ["pull_skill", "list_available_skills"] }), true);
});

test("场景6：路由严格执行权限隔离（403）、参数校验（400）、项目不存在（404）与服务不可用（503 不回填 0）", async () => {
  const projectId = randomUUID();
  const otherProjectId = randomUUID();
  let actor: Actor | undefined = {
    type: "api_token",
    id: "tok-1",
    name: "reader",
    projectId,
    scopes: ["projects:read"],
  };
  let mode: "ok" | "missing" | "throw" = "ok";

  const mockDb = async (strings: TemplateStringsArray) => {
    const query = strings.join("?");
    if (mode === "throw") throw new Error("db unavailable");
    if (query.includes("FROM projects")) {
      return mode === "missing" ? [] : [{ id: projectId }];
    }
    if (query.includes("FROM project_knowledge_items")) {
      return [{ kind: "memory", count: 2 }];
    }
    if (query.includes("FROM skill_sources")) {
      return [{ id: "src-1", name: "ext", official_catalog_version: null, catalog_json: [{ id: "m1" }, { id: "m2" }, { id: "m3" }] }];
    }
    if (query.includes("FROM jobs")) {
      return [];
    }
    return [];
  };

  const app = Fastify();
  app.addHook("onRequest", async (req) => {
    req.actor = actor;
  });
  registerSkillObservabilityRoutes(app, { db: mockDb as never });

  try {
    const okRes = await app.inject({ method: "GET", url: `/projects/${projectId}/skill-observability` });
    assert.equal(okRes.statusCode, 200, okRes.body);
    assert.equal(okRes.json().catalog_scope.external_module_count, 3);
    assert.equal(okRes.json().catalog_scope.global_catalog_empty, false);

    // 跨项目越权 -> 403
    const crossRes = await app.inject({ method: "GET", url: `/projects/${otherProjectId}/skill-observability` });
    assert.equal(crossRes.statusCode, 403);
    assert.equal(crossRes.json().error_code, "SKILL_OBSERVABILITY_SCOPE_DENIED");

    // 权限撤销（缺 projects:read 或无 actor）-> 403
    actor = { ...actor!, scopes: ["projects:write"] };
    assert.equal((await app.inject({ method: "GET", url: `/projects/${projectId}/skill-observability` })).statusCode, 403);
    actor = undefined;
    assert.equal((await app.inject({ method: "GET", url: `/projects/${projectId}/skill-observability` })).statusCode, 403);

    // 参数校验失败 -> 400
    actor = { type: "api_token", id: "tok-1", name: "reader", projectId, scopes: ["projects:read"] };
    assert.equal((await app.inject({ method: "GET", url: "/projects/not-a-uuid/skill-observability" })).statusCode, 400);
    assert.equal((await app.inject({ method: "GET", url: `/projects/${projectId}/skill-observability?extra=1` })).statusCode, 400);
    assert.equal((await app.inject({ method: "GET", url: `/projects/${projectId}/skill-observability?since=bad` })).statusCode, 400);

    // 项目不存在 -> 404
    mode = "missing";
    const notFoundRes = await app.inject({ method: "GET", url: `/projects/${projectId}/skill-observability` });
    assert.equal(notFoundRes.statusCode, 404);
    assert.equal(notFoundRes.json().error_code, "SKILL_OBSERVABILITY_PROJECT_NOT_FOUND");

    // 底层统计不可用 -> 503，绝不返回 200 或零值统计对象
    mode = "throw";
    const unavailableRes = await app.inject({ method: "GET", url: `/projects/${projectId}/skill-observability` });
    assert.equal(unavailableRes.statusCode, 503);
    assert.equal(unavailableRes.json().error_code, "SKILL_OBSERVABILITY_UNAVAILABLE");
    assert.equal(unavailableRes.json().job_counts, undefined);
  } finally {
    await app.close();
  }
});

test("任务详情单 Job 观测摘要与项目级入口权限一致：仅 tasks:read 或撤权后零查询且省略字段", async () => {
  const projectId = randomUUID();
  const otherProjectId = randomUUID();
  const job = {
    id: randomUUID(),
    type: "explore",
    transcript_uri: "evidence://job-1",
    agent_snapshot_json: makeSnapshot({ externalSources: [{ module_count: 2 }] }),
  };

  let dbCalls = 0;
  const mockDb = async (strings: TemplateStringsArray) => {
    dbCalls += 1;
    const query = strings.join("?");
    if (query.includes("FROM skill_sources")) {
      return [{ id: "src-1", name: "ext", official_catalog_version: null, catalog_json: [{ id: "m1" }, { id: "m2" }] }];
    }
    return [];
  };

  // 仅具备 tasks:read（无 projects:read）-> 返回 undefined 且不得触发任何数据库查询。
  const tasksOnly: Actor = {
    type: "api_token",
    id: "tok-tasks",
    name: "tasks-reader",
    projectId,
    scopes: ["tasks:read"],
  };
  assert.equal(canReadProjectSkillObservability(tasksOnly, projectId), false);
  assert.equal(await readAuthorizedJobSkillObservability(mockDb as never, tasksOnly, job, projectId), undefined);
  assert.equal(dbCalls, 0);

  // 跨项目 projects:read -> 返回 undefined 且零查询。
  const crossProject: Actor = {
    type: "api_token",
    id: "tok-cross",
    name: "cross-reader",
    projectId: otherProjectId,
    scopes: ["projects:read"],
  };
  assert.equal(await readAuthorizedJobSkillObservability(mockDb as never, crossProject, job, projectId), undefined);
  assert.equal(dbCalls, 0);

  // 撤权（undefined actor）-> 返回 undefined 且零查询。
  assert.equal(await readAuthorizedJobSkillObservability(mockDb as never, undefined, job, projectId), undefined);
  assert.equal(dbCalls, 0);

  // 具备匹配项目 projects:read -> 正常查询并返回摘要。
  const authorized: Actor = {
    type: "api_token",
    id: "tok-proj",
    name: "proj-reader",
    projectId,
    scopes: ["tasks:read", "projects:read"],
  };
  const summary = await readAuthorizedJobSkillObservability(mockDb as never, authorized, job, projectId);
  assert.ok(summary && typeof summary === "object");
  assert.ok(dbCalls > 0);
  assert.equal(summary.catalog_scope.external_module_count, 2);

  // 有权限但底层 DB 失败 -> 返回 null（调用方明确展示未知，不回填 0）。
  const failingDb = async () => {
    throw new Error("db error");
  };
  assert.equal(await readAuthorizedJobSkillObservability(failingDb as never, authorized, job, projectId), null);
});

test("观察组占比分子严格限定在观察组交集内：组外记录不计入分子（无→0%、仅A→100%、仅B→0%、A+B→100%）", () => {
  const projectId = randomUUID();
  const jobA: ObservabilityJobInput = {
    id: randomUUID(),
    type: "explore",
    transcript_uri: "evidence://a",
    agent_snapshot_json: makeSnapshot({ externalSources: [{ module_count: 1 }] }),
  };
  const jobB: ObservabilityJobInput = {
    id: randomUUID(),
    type: "explore",
    transcript_uri: "evidence://b",
    // B 获授权但缺少目录快照，不属于观察组。
    agent_snapshot_json: { platform_tools: ["search_skills", "list_available_skills", "pull_skill"] },
  };
  const usageFor = (jobId: string): ObservabilityUsageInput => ({
    job_id: jobId,
    attempt_id: "att-1",
    selector: "official:sqli-check",
    content_sha256: HASH_A,
    feedback_json: null,
  });

  const cases = [
    { name: "无记录", usages: [], totalPulled: 0, cohortPulled: 0, rate: 0 },
    { name: "仅组内 A", usages: [usageFor(jobA.id)], totalPulled: 1, cohortPulled: 1, rate: 1 },
    { name: "仅组外 B", usages: [usageFor(jobB.id)], totalPulled: 1, cohortPulled: 0, rate: 0 },
    { name: "A 和 B 均有记录", usages: [usageFor(jobA.id), usageFor(jobB.id)], totalPulled: 2, cohortPulled: 1, rate: 1 },
  ] as const;

  for (const tc of cases) {
    const summary = computeProjectSkillObservability({
      projectId,
      samplingSnapshotAt: SNAPSHOT_AT,
      filters: {},
      projectSkillCount: 0,
      projectMemoryCount: 0,
      externalSourceCount: 1,
      externalModuleCount: 1,
      liveReadable: true,
      jobs: [jobA, jobB],
      usages: tc.usages,
    });
    const parsed = SkillObservabilitySummarySchema.parse(summary);
    assert.equal(parsed.job_counts.observed_group_jobs, 1, tc.name);
    assert.equal(parsed.job_counts.business_skill_pulled_jobs, tc.totalPulled, tc.name);
    assert.equal(parsed.job_counts.observed_group_pulled_jobs, tc.cohortPulled, tc.name);
    assert.equal(parsed.job_counts.observed_group_pull_rate, tc.rate, tc.name);
    assert.ok(
      parsed.job_counts.observed_group_pull_rate !== null &&
      parsed.job_counts.observed_group_pull_rate >= 0 &&
      parsed.job_counts.observed_group_pull_rate <= 1,
      tc.name,
    );
  }
});

test("逐 Skill 优化信号、历史无 returned_selectors 诚实为 null 与平台 API 汇总", () => {
  const projectId = randomUUID();
  const job1: ObservabilityJobInput = {
    id: randomUUID(),
    type: "explore",
    transcript_uri: "evidence://1",
    agent_snapshot_json: makeSnapshot({ externalSources: [{ module_count: 3 }] }),
  };
  const job2: ObservabilityJobInput = {
    id: randomUUID(),
    type: "explore",
    transcript_uri: "evidence://2",
    agent_snapshot_json: makeSnapshot({ externalSources: [{ module_count: 3 }] }),
  };
  const job3: ObservabilityJobInput = {
    id: randomUUID(),
    type: "verify",
    transcript_uri: "evidence://3",
    agent_snapshot_json: makeSnapshot({ externalSources: [{ module_count: 3 }] }),
  };

  // 1) 无 returned_selectors 的历史审计：search_hit_count 与 searched_not_pulled_count 必须为 null
  const legacy = computeProjectSkillObservability({
    projectId,
    samplingSnapshotAt: SNAPSHOT_AT,
    filters: {},
    projectSkillCount: 1,
    projectMemoryCount: 0,
    externalSourceCount: 1,
    externalModuleCount: 3,
    liveReadable: true,
    jobs: [job1],
    usages: [
      {
        job_id: job1.id,
        attempt_id: "att-1",
        selector: "official:sqli-check",
        content_sha256: HASH_A,
        feedback_json: null,
        created_at: "2026-12-26T08:00:00.000Z",
      },
    ],
    auditEvidence: [{ job_id: job1.id, action: "project_knowledge.skill_query_matched" }],
  });
  const legacyParsed = SkillObservabilitySummarySchema.parse(legacy);
  assert.equal(legacyParsed.skill_items.length, 1);
  assert.equal(legacyParsed.skill_items[0]!.search_hit_count, null);
  assert.equal(legacyParsed.skill_items[0]!.searched_not_pulled_count, null);
  assert.equal(legacyParsed.skill_items[0]!.pull_count_source, "dedup");

  // 2) 含 returned_selectors 与 platform_api 调用的完整聚合与确定性优先级排序
  const summary = computeProjectSkillObservability({
    projectId,
    samplingSnapshotAt: SNAPSHOT_AT,
    filters: {},
    projectSkillCount: 1,
    projectMemoryCount: 0,
    externalSourceCount: 1,
    externalModuleCount: 3,
    liveReadable: true,
    jobs: [job1, job2, job3],
    usages: [
      {
        job_id: job1.id,
        attempt_id: "att-1",
        selector: "project:auth-bypass",
        content_sha256: HASH_A,
        feedback_json: makeFeedback("success", true),
        created_at: "2026-12-26T09:00:00.000Z",
      },
      {
        job_id: job2.id,
        attempt_id: "att-1",
        selector: "official:ssrf-guide",
        content_sha256: HASH_A,
        feedback_json: makeFeedback("failure", false),
        created_at: "2026-12-26T09:05:00.000Z",
      },
      {
        job_id: job2.id,
        attempt_id: "att-2",
        selector: "official:ssrf-guide",
        content_sha256: HASH_A,
        feedback_json: makeFeedback("failure", true),
      },
      {
        job_id: job3.id,
        attempt_id: "att-1",
        selector: "project:auth-bypass",
        content_sha256: HASH_A,
        feedback_json: makeFeedback("inapplicable", false),
      },
    ],
    auditEvidence: [
      {
        job_id: job1.id,
        action: "project_knowledge.skill_query_matched",
        after_json: { returned_selectors: ["project:auth-bypass", "official:idor-check"] },
        at: "2026-12-26T08:59:00.000Z",
      },
      {
        job_id: job2.id,
        action: "project_knowledge.skill_query_matched",
        after_json: { returned_selectors: ["official:idor-check", "official:ssrf-guide"] },
        at: "2026-12-26T09:01:00.000Z",
      },
      {
        job_id: job3.id,
        action: "project_knowledge.skill_query_matched",
        after_json: { returned_selectors: ["official:idor-check"] },
        at: "2026-12-26T09:10:00.000Z",
      },
      {
        job_id: job1.id,
        action: "project_knowledge.skill_pull_requested",
        after_json: { selector: "project:auth-bypass", request_count: 1 },
        at: "2026-12-26T09:00:00.000Z",
      },
      {
        job_id: job3.id,
        action: "project_knowledge.skill_pull_failed",
        after_json: { selector: "official:broken-skill", selector_verified: true },
        at: "2026-12-26T09:12:00.000Z",
      },
      {
        job_id: job3.id,
        action: "project_knowledge.skill_pull_denied",
        after_json: { selector: "official:UNAUTH_DENIED_PROBE" },
        at: "2026-12-26T09:13:00.000Z",
      },
      {
        job_id: job3.id,
        action: "project_knowledge.skill_pull_requested",
        after_json: { selector: "official:FORGED_UNAUTH_REQ", request_count: 1 },
        at: "2026-12-26T09:14:00.000Z",
      },
      {
        job_id: job3.id,
        action: "project_knowledge.skill_pull_failed",
        after_json: { selector: "official:FORGED_UNAUTH_FAIL" },
        at: "2026-12-26T09:15:00.000Z",
      },
      {
        job_id: job1.id,
        action: "platform_api.operation_called",
        result: "ok",
        after_json: { operation: "emit_progress", status_code: 200, duration_ms: 40 },
        at: "2026-12-26T09:00:10.000Z",
      },
      {
        job_id: job1.id,
        action: "platform_api.operation_called",
        result: "denied",
        error_code: "OPERATION_NOT_ALLOWED",
        after_json: { operation: "emit_finding", status_code: 403, duration_ms: 12 },
        at: "2026-12-26T09:00:20.000Z",
      },
      {
        job_id: job2.id,
        action: "platform_api.operation_called",
        result: "ok",
        after_json: { operation: "emit_progress", status_code: 200, duration_ms: 60 },
        at: "2026-12-26T09:02:00.000Z",
      },
    ],
  });
  const parsed = SkillObservabilitySummarySchema.parse(summary);
  assert.equal(parsed.stage_breakdown.pull_denied_jobs, 1);
  assert.equal(
    parsed.skill_items.some((item) => item.selector.includes("UNAUTH") || item.selector.includes("FORGED")),
    false,
    "被拒或未授权的原始 selector 不得投影进逐条 Skill 列表",
  );
  assert.equal(parsed.funnel.unhelpful_jobs, 1, "同一任务两次负评只计一个任务");
  assert.equal(parsed.skill_counts?.unhelpful_feedback_count, 1);
  assert.deepEqual(
    parsed.skill_items.map((item) => [item.selector, item.optimization_signal, item.feedback_unhelpful_count]),
    [
      ["official:broken-skill", "pull_errors", 0],
      ["official:ssrf-guide", "unhelpful_feedback", 2],
      ["official:idor-check", "high_drop_off", 0],
      ["project:auth-bypass", "healthy", 0],
    ],
  );
  const idor = parsed.skill_items.find((item) => item.selector === "official:idor-check")!;
  assert.equal(idor.search_hit_count, 3);
  assert.equal(idor.searched_not_pulled_count, 3);
  assert.equal(parsed.platform_api_summary.length, 2);
  assert.equal(parsed.platform_api_summary[0]!.operation, "emit_progress");
  assert.equal(parsed.platform_api_summary[0]!.total_calls, 2);
  assert.equal(parsed.platform_api_summary[0]!.avg_duration_ms, 50);

  // 3) 单 Job 明细：同时返回 skill_records（含 searched_only）与 platform_api_calls 时间线
  const jobSummary = computeJobSkillObservability({
    job: job1,
    liveReadable: true,
    usages: [
      {
        job_id: job1.id,
        attempt_id: "att-1",
        selector: "project:auth-bypass",
        content_sha256: HASH_A,
        feedback_json: makeFeedback("success", true),
        created_at: "2026-12-26T09:00:00.000Z",
      },
    ],
    auditEvidence: [
      {
        job_id: job1.id,
        action: "project_knowledge.skill_query_matched",
        after_json: { returned_selectors: ["project:auth-bypass", "official:idor-check"] },
        at: "2026-12-26T08:59:00.000Z",
      },
      {
        job_id: job1.id,
        action: "platform_api.operation_called",
        result: "ok",
        after_json: { operation: "emit_progress", status_code: 200, duration_ms: 40 },
        at: "2026-12-26T09:00:10.000Z",
      },
      {
        job_id: job1.id,
        action: "platform_api.operation_called",
        result: "denied",
        error_code: "OPERATION_NOT_ALLOWED",
        after_json: { operation: "emit_finding", status_code: 403, duration_ms: 12 },
        at: "2026-12-26T09:00:20.000Z",
      },
      {
        job_id: job1.id,
        action: "project_knowledge.skill_pull_denied",
        after_json: { selector: "official:UNAUTH_JOB_DENIED" },
        at: "2026-12-26T09:00:25.000Z",
      },
      {
        job_id: job1.id,
        action: "project_knowledge.skill_pull_failed",
        after_json: { selector: "official:UNAUTH_JOB_FAILED" },
        at: "2026-12-26T09:00:30.000Z",
      },
    ],
  });
  assert.equal(
    jobSummary.skill_records.some((r) => r.selector.includes("UNAUTH")),
    false,
    "单 Job 观测明细不得投影被拒或未授权的原始 selector",
  );
  assert.deepEqual(
    jobSummary.skill_records.map((r) => [r.selector, r.status]),
    [
      ["project:auth-bypass", "adopted"],
      ["official:idor-check", "searched_only"],
    ],
  );
  assert.equal(jobSummary.skill_records.find((r) => r.selector === "project:auth-bypass")?.feedback_outcome, "success");
  assert.equal(jobSummary.platform_api_calls.length, 2);
  assert.equal(jobSummary.platform_api_calls[0]!.operation, "emit_finding");
  assert.equal(jobSummary.platform_api_calls[0]!.status, "denied");
  assert.equal(jobSummary.platform_api_calls[0]!.error_code, "OPERATION_NOT_ALLOWED");
  assert.equal(jobSummary.platform_api_summary.length, 2);
});

test("目录浏览与关键词搜索分离：has_query=false 计入 browse_hit_count 且不触发 high_drop_off", () => {
  const projectId = randomUUID();
  const job1: ObservabilityJobInput = {
    id: randomUUID(),
    type: "explore",
    transcript_uri: "evidence://b1",
    agent_snapshot_json: makeSnapshot({ externalSources: [{ module_count: 2 }] }),
  };
  const job2: ObservabilityJobInput = {
    id: randomUUID(),
    type: "explore",
    transcript_uri: "evidence://b2",
    agent_snapshot_json: makeSnapshot({ externalSources: [{ module_count: 2 }] }),
  };
  const builtinId = "f150e774-1111-4444-8888-000000000001";
  const parsedSource = extractCatalogEntriesFromSourceRow({
    id: builtinId,
    name: BUILTIN_SKILL_SOURCE_NAME,
    official_catalog_version: 2,
    catalog_json: [
      { id: "vuln-definitions", name: "漏洞定义", kind: "skill" },
      { id: "dormant-guide", name: "休眠指南", kind: "skill" },
      { id: "internal-agent", name: "非技能模块", kind: "agent" },
    ],
  });
  assert.equal(parsedSource.entries.length, 2);
  assert.equal(parsedSource.entries[0]!.sourceKind, "builtin");
  assert.equal(isBrowseQueryAudit({ operation: "list_available_skills", has_query: false }), true);
  assert.equal(isBrowseQueryAudit({ operation: "search_skills", has_query: true }), false);

  const summary = computeProjectSkillObservability({
    projectId,
    samplingSnapshotAt: SNAPSHOT_AT,
    filters: {},
    projectSkillCount: 0,
    projectMemoryCount: 0,
    externalSourceCount: 1,
    externalModuleCount: 2,
    liveReadable: true,
    jobs: [job1, job2],
    usages: [
      {
        job_id: job1.id,
        attempt_id: "att-1",
        selector: `${builtinId}:vuln-definitions`,
        content_sha256: HASH_A,
        feedback_json: null,
        created_at: "2026-12-26T10:00:00.000Z",
      },
    ],
    auditEvidence: [
      {
        job_id: job1.id,
        action: "project_knowledge.skill_query_matched",
        after_json: {
          operation: "list_available_skills",
          has_query: false,
          returned_selectors: [`${builtinId}:vuln-definitions`, `${builtinId}:dormant-guide`],
        },
      },
      {
        job_id: job2.id,
        action: "project_knowledge.skill_query_matched",
        after_json: {
          operation: "list_available_skills",
          has_query: false,
          returned_selectors: [`${builtinId}:dormant-guide`],
        },
      },
    ],
    catalogEntries: parsedSource.entries,
  });

  const parsed = SkillObservabilitySummarySchema.parse(summary);
  const pulled = parsed.skill_items.find((i) => i.selector === `${builtinId}:vuln-definitions`)!;
  const dormant = parsed.skill_items.find((i) => i.selector === `${builtinId}:dormant-guide`)!;

  // 无反馈且无关键词搜索转化 -> evidence_insufficient（绝不误标 healthy）
  assert.equal(pulled.source_kind, "builtin");
  assert.equal(pulled.display_name, "漏洞定义");
  assert.equal(pulled.search_hit_count, null);
  assert.equal(pulled.browse_hit_count, 1);
  assert.equal(pulled.feedback_unrated_count, 1);
  assert.equal(pulled.optimization_signal, "evidence_insufficient");

  // 仅被目录浏览命中 2 次且零拉取 -> unused_in_catalog（绝不误触发 high_drop_off）
  assert.equal(dormant.browse_hit_count, 2);
  assert.equal(dormant.pull_count, 0);
  assert.equal(dormant.optimization_signal, "unused_in_catalog");

  // 统一任务口径漏斗
  assert.deepEqual(parsed.funnel, {
    authorized_jobs: 2,
    discovered_jobs: 2,
    searched_jobs: null,
    browsed_jobs: 2,
    pulled_jobs: 1,
    feedback_jobs: 0,
    adopted_jobs: 0,
    unhelpful_jobs: 0,
  });

  // 回退解析剥离 UUID 前缀
  const meta = resolveSkillDisplayMeta("f250e774-2222-4444-8888-000000000002:idor-guide");
  assert.equal(meta.displayName, "idor-guide");
  assert.equal(meta.sourceKind, "external");
});

test("全局跨项目聚合：4 档拉取率分桶、按未拉取拖累排序、覆盖项目数与 GET /skill-observability 鉴权", async () => {
  const mkJobs = (n: number): ObservabilityJobInput[] =>
    Array.from({ length: n }, (_, i) => ({
      id: randomUUID(),
      type: "explore",
      transcript_uri: `evidence://j-${i}`,
      agent_snapshot_json: makeSnapshot({ externalSources: [{ module_count: 2 }] }),
    }));
  const builtinEntry = {
    selector: "src-b:vuln-def",
    displayName: "漏洞定义",
    sourceName: BUILTIN_SKILL_SOURCE_NAME,
    sourceKind: "builtin" as const,
  };
  const pHighJobs = mkJobs(2);
  const pMedJobs = mkJobs(4);
  const pLowJobs = mkJobs(20);
  const pZeroJobs = mkJobs(5);
  const pInactiveJobs = mkJobs(0);
  const pHighId = randomUUID();
  const pMedId = randomUUID();
  const pLowId = randomUUID();
  const pZeroId = randomUUID();
  const pInactiveId = randomUUID();

  const useJob = (job: ObservabilityJobInput, feedback: ObservabilityUsageInput["feedback_json"]): ObservabilityUsageInput => ({
    job_id: job.id,
    attempt_id: "att-1",
    selector: builtinEntry.selector,
    content_sha256: HASH_A,
    feedback_json: feedback,
  });

  const global = computeGlobalSkillObservability({
    samplingSnapshotAt: SNAPSHOT_AT,
    filters: {},
    liveReadable: true,
    globalExternalSourceCount: 1,
    globalExternalModuleCount: 1,
    globalExternalEntries: [builtinEntry],
    projects: [
      {
        id: pHighId, name: "P-High", projectSkillCount: 0, projectMemoryCount: 0,
        externalSourceCount: 1, externalModuleCount: 1, catalogEntries: [builtinEntry],
        jobs: pHighJobs, usages: [useJob(pHighJobs[0]!, makeFeedback("success", true))], auditEvidence: [],
      },
      {
        id: pMedId, name: "P-Med", projectSkillCount: 0, projectMemoryCount: 0,
        externalSourceCount: 1, externalModuleCount: 1, catalogEntries: [builtinEntry],
        jobs: pMedJobs, usages: [useJob(pMedJobs[0]!, makeFeedback("failure"))], auditEvidence: [],
      },
      {
        id: pLowId, name: "P-Low", projectSkillCount: 0, projectMemoryCount: 0,
        externalSourceCount: 1, externalModuleCount: 1, catalogEntries: [builtinEntry],
        jobs: pLowJobs, usages: [useJob(pLowJobs[0]!, makeFeedback("inapplicable"))], auditEvidence: [],
      },
      {
        id: pZeroId, name: "P-Zero", projectSkillCount: 0, projectMemoryCount: 0,
        externalSourceCount: 1, externalModuleCount: 1, catalogEntries: [builtinEntry],
        jobs: pZeroJobs, usages: [], auditEvidence: [],
      },
      {
        id: pInactiveId, name: "P-Inactive", projectSkillCount: 0, projectMemoryCount: 0,
        externalSourceCount: 1, externalModuleCount: 1, catalogEntries: [builtinEntry],
        jobs: pInactiveJobs, usages: [], auditEvidence: [],
      },
    ],
  });

  const parsed = GlobalSkillObservabilitySummarySchema.parse(global);
  assert.equal(parsed.project_scope_summary.total_projects, 5);
  assert.equal(parsed.project_scope_summary.active_projects, 4);
  assert.equal(parsed.project_scope_summary.pulled_projects, 3);
  assert.deepEqual(parsed.project_scope_summary.pull_rate_buckets, {
    high: 1,   // P-High 1/2 = 50%
    medium: 1, // P-Med 1/4 = 25%
    low: 1,    // P-Low 1/20 = 5%
    zero: 1,   // P-Zero 0/5 = 0%
  });
  // 默认按未拉取授权任务数降序：P-Low (19) > P-Zero (5) > P-Med (3) > P-High (1) > P-Inactive (0)
  assert.deepEqual(
    parsed.project_summaries.map((p) => p.project_name),
    ["P-Low", "P-Zero", "P-Med", "P-High", "P-Inactive"],
  );
  assert.equal(parsed.skill_items[0]!.project_coverage_count, 3);
  assert.equal(parsed.funnel.unhelpful_jobs, 1);
  assert.equal(parsed.skill_items[0]!.feedback_unhelpful_count, 1);
  assert.equal(parsed.skill_items[0]!.optimization_signal, "unhelpful_feedback");
  assert.deepEqual(parsed.project_summaries.map((p) => p.unhelpful_count), [0, 0, 1, 0, 0]);

  // 验证 GET /skill-observability 鉴权、项目 token 隔离与 503 不可用
  let actor: Actor | undefined = {
    type: "api_token",
    id: "tok-global",
    name: "global-reader",
    projectId: null,
    scopes: ["projects:read"],
  };
  let seenActorProjectId: string | null = "unset";
  let throwDb = false;
  const mockDb = async (strings: TemplateStringsArray, ...values: unknown[]) => {
    if (throwDb) throw new Error("boom");
    const q = strings.join("?");
    if (q.includes("FROM projects")) {
      seenActorProjectId = (values[0] as string | null) ?? null;
      return [{ id: pHighId, name: "P-High" }];
    }
    if (q.includes("FROM skill_sources")) {
      return [{ id: "src-b", name: BUILTIN_SKILL_SOURCE_NAME, official_catalog_version: 1, catalog_json: [{ id: "vuln-def", name: "漏洞定义", kind: "skill" }] }];
    }
    return [];
  };
  const app = Fastify();
  app.addHook("onRequest", async (req) => { req.actor = actor; });
  registerSkillObservabilityRoutes(app, { db: mockDb as never });
  try {
    const okGlobal = await app.inject({ method: "GET", url: "/skill-observability" });
    assert.equal(okGlobal.statusCode, 200, okGlobal.body);
    assert.equal(seenActorProjectId, null);
    assert.equal(okGlobal.json().scope, "global");
    assert.ok(Number(okGlobal.headers["x-ratelimit-limit"]) === 300);

    // 项目 token 仅查本项目
    actor = { type: "api_token", id: "tok-p", name: "p-reader", projectId: pHighId, scopes: ["projects:read"] };
    const okScoped = await app.inject({ method: "GET", url: "/skill-observability" });
    assert.equal(okScoped.statusCode, 200);
    assert.equal(seenActorProjectId, pHighId);

    // 缺 scope -> 403
    actor = { type: "api_token", id: "tok-w", name: "w", projectId: null, scopes: ["tasks:read"] };
    assert.equal((await app.inject({ method: "GET", url: "/skill-observability" })).statusCode, 403);

    // 无 actor -> 403
    actor = undefined;
    assert.equal((await app.inject({ method: "GET", url: "/skill-observability" })).statusCode, 403);

    // DB 故障 -> 503
    actor = { type: "api_token", id: "tok-global", name: "global-reader", projectId: null, scopes: ["projects:read"] };
    throwDb = true;
    const failRes = await app.inject({ method: "GET", url: "/skill-observability" });
    assert.equal(failRes.statusCode, 503);
    assert.equal(failRes.json().error_code, "SKILL_OBSERVABILITY_UNAVAILABLE");
  } finally {
    await app.close();
  }
});

test("全局 unpulled_authorized_jobs 复用逐任务口径，不受非授权拉取记录抵消", () => {
  const projA = "00000000-0000-4000-8000-0000000000a1";
  const projB = "00000000-0000-4000-8000-0000000000b1";
  const authSnapshot = { platform_tools: ["search_skills", "pull_skill"] };
  const pullOnlySnapshot = { platform_tools: ["pull_skill"] };
  const mkJob = (id: string, snapshot: Record<string, unknown>) => ({
    id,
    type: "explore",
    transcript_uri: `evidence://${id}`,
    agent_snapshot_json: snapshot,
  });
  const aAuth1 = mkJob("a-auth-1", authSnapshot);
  const aAuth2 = mkJob("a-auth-2", authSnapshot);
  const aPullOnly1 = mkJob("a-pull-1", pullOnlySnapshot);
  const aPullOnly2 = mkJob("a-pull-2", pullOnlySnapshot);
  const bAuth1 = mkJob("b-auth-1", authSnapshot);
  const mkUsage = (jobId: string): ObservabilityUsageInput => ({
    job_id: jobId,
    attempt_id: `att-${jobId}`,
    selector: "official:sqli",
    content_sha256: "b".repeat(64),
    feedback_json: null,
  });

  const result = computeGlobalSkillObservability({
    samplingSnapshotAt: "2026-12-27T00:00:00.000Z",
    filters: {},
    liveReadable: true,
    globalExternalSourceCount: 1,
    globalExternalModuleCount: 1,
    globalExternalEntries: [
      { selector: "official:sqli", displayName: "SQL 注入", sourceName: "Official", sourceKind: "external" },
    ],
    projects: [
      {
        id: projA,
        name: "Project-A",
        projectSkillCount: 0,
        projectMemoryCount: 0,
        externalSourceCount: 1,
        externalModuleCount: 1,
        catalogEntries: [],
        jobs: [aAuth1, aAuth2, aPullOnly1, aPullOnly2],
        usages: [mkUsage(aPullOnly1.id), mkUsage(aPullOnly2.id)],
        auditEvidence: [],
      },
      {
        id: projB,
        name: "Project-B",
        projectSkillCount: 0,
        projectMemoryCount: 0,
        externalSourceCount: 1,
        externalModuleCount: 1,
        catalogEntries: [],
        jobs: [bAuth1],
        usages: [],
        auditEvidence: [],
      },
    ],
  });

  const parsed = GlobalSkillObservabilitySummarySchema.parse(result);
  assert.equal(parsed.project_summaries[0]!.project_id, projA);
  assert.equal(parsed.project_summaries[0]!.unpulled_authorized_jobs, 2);
  assert.equal(parsed.project_summaries[1]!.project_id, projB);
  assert.equal(parsed.project_summaries[1]!.unpulled_authorized_jobs, 1);
  const sumUnpulled = parsed.project_summaries.reduce((acc, p) => acc + p.unpulled_authorized_jobs, 0);
  assert.equal(sumUnpulled, parsed.stage_breakdown.authorized_without_usage_jobs);
  assert.equal(parsed.stage_breakdown.authorized_without_usage_jobs, 3);
});

test("#1915：字符串化 after_json 历史审计不静默改写或反序列化，只读标明证据不完整", () => {
  assert.equal(isMalformedAuditAfterJson(null), false);
  assert.equal(isMalformedAuditAfterJson(undefined), false);
  assert.equal(isMalformedAuditAfterJson({ operation: "emit_progress" }), false);
  assert.equal(isMalformedAuditAfterJson('{"operation":"emit_progress"}'), true);
  assert.equal(isMalformedAuditAfterJson(["unexpected"]), true);
  assert.equal(isMalformedAuditAfterJson(123), true);
  assert.equal(readAuditRequestCount('{"request_count":3}'), undefined);
  assert.equal(readAuditRequestCount({ request_count: 3 }), 3);

  const skillActions = new Set([
    "project_knowledge.skill_query_matched",
    "project_knowledge.skill_pull_requested",
  ]);
  const summary = summarizeMalformedAuditRows(
    [
      {
        job_id: "job-1",
        action: "platform_api.operation_called",
        after_json: '{"operation":"emit_progress","status_code":200}',
        at: "2026-12-28T01:00:00.000Z",
      },
      {
        job_id: "job-1",
        action: "project_knowledge.skill_query_matched",
        after_json: '{"returned_selectors":["official:sqli"]}',
        at: "2026-12-28T02:00:00.000Z",
      },
      {
        job_id: "job-2",
        action: "platform_api.operation_called",
        after_json: { operation: "emit_fact", status_code: 200 },
        at: "2026-12-28T03:00:00.000Z",
      },
    ],
    "platform_api.operation_called",
    skillActions,
  );
  assert.deepEqual(summary, {
    total_malformed_rows: 2,
    platform_api_malformed_rows: 1,
    skill_audit_malformed_rows: 1,
    affected_job_count: 1,
    earliest_at: "2026-12-28T01:00:00.000Z",
    latest_at: "2026-12-28T02:00:00.000Z",
  });
  const note = formatMalformedAuditDataNote(summary);
  assert.ok(note && note.includes("平台调用审计 1 条") && note.includes("Skill 审计 1 条"));
  assert.ok(note.includes("原始历史记录未改写") && note.includes("无法确认实际调用次数"));

  const projId = "00000000-0000-4000-8000-0000000000c1";
  const job1 = {
    id: "job-1",
    type: "explore",
    transcript_uri: "evidence://job-1",
    agent_snapshot_json: makeSnapshot({ externalSources: [{ module_count: 1 }] }),
  };
  const malformedAudit = [
    {
      job_id: job1.id,
      action: "platform_api.operation_called",
      result: "ok",
      after_json: '{"operation":"emit_progress","status_code":200}',
      at: "2026-12-28T01:00:00.000Z",
    },
    {
      job_id: job1.id,
      action: "project_knowledge.skill_query_matched",
      result: "ok",
      after_json: '{"returned_selectors":["official:sqli"]}',
      at: "2026-12-28T02:00:00.000Z",
    },
  ];
  const jobObs = computeJobSkillObservability({
    job: job1,
    liveReadable: true,
    usages: [],
    auditEvidence: malformedAudit,
  });
  assert.equal(jobObs.platform_api_calls.length, 0);
  assert.equal(jobObs.platform_api_summary.length, 0);
  assert.equal(jobObs.evidence_label, "证据不完整");
  assert.ok(jobObs.data_notes?.some((line) => line.includes("平台调用审计 1 条")));

  const projectObs = computeProjectSkillObservability({
    projectId: projId,
    samplingSnapshotAt: SNAPSHOT_AT,
    filters: {},
    projectSkillCount: 0,
    projectMemoryCount: 0,
    externalSourceCount: 1,
    externalModuleCount: 1,
    liveReadable: true,
    jobs: [job1],
    usages: [],
    auditEvidence: malformedAudit,
  });
  assert.equal(projectObs.platform_api_summary.length, 0);
  assert.ok(projectObs.data_notes.some((line) => line.includes("证据不完整")));

  const globalObs = computeGlobalSkillObservability({
    samplingSnapshotAt: SNAPSHOT_AT,
    filters: {},
    liveReadable: true,
    globalExternalSourceCount: 1,
    globalExternalModuleCount: 1,
    globalExternalEntries: [],
    projects: [
      {
        id: projId,
        name: "Project-C",
        projectSkillCount: 0,
        projectMemoryCount: 0,
        externalSourceCount: 1,
        externalModuleCount: 1,
        catalogEntries: [],
        jobs: [job1],
        usages: [],
        auditEvidence: malformedAudit,
      },
    ],
  });
  assert.equal(globalObs.platform_api_summary.length, 0);
  assert.ok(globalObs.data_notes.some((line) => line.includes("证据不完整")));
});

test("#1944 技能观测服务端 section=summary|core|details 分节、跳过平台 API 审计与非法参数拒绝", async () => {
  const projectId = randomUUID();
  const jobId = randomUUID();
  const actor: Actor = {
    type: "api_token",
    id: "tok-1944",
    name: "reader",
    projectId: null,
    scopes: ["projects:read"],
  };
  const executedAuditParams: unknown[][] = [];
  let mode: "ok" | "missing" | "throw" = "ok";

  const mockDb = async (strings: TemplateStringsArray, ...values: unknown[]) => {
    if (mode === "throw") throw new Error("boom");
    const q = strings.join("?");
    if (q.includes("FROM projects")) {
      return mode === "missing" ? [] : [{ id: projectId, name: "支付核心" }];
    }
    if (q.includes("FROM skill_sources")) {
      return [
        {
          id: "src-1",
          name: "Official",
          official_catalog_version: null,
          catalog_json: [
            { id: "sqli-check", name: "SQL 注入", kind: "skill" },
            { id: "idor-check", name: "越权检测", kind: "skill" },
          ],
        },
      ];
    }
    if (q.includes("FROM jobs")) {
      return [
        {
          id: jobId,
          project_id: projectId,
          type: "explore",
          transcript_uri: "evidence://j1",
          agent_snapshot_json: makeSnapshot({ externalSources: [{ module_count: 2 }] }),
        },
      ];
    }
    if (q.includes("FROM project_knowledge_usages")) {
      return [
        {
          project_id: projectId,
          job_id: jobId,
          attempt_id: "att-1",
          selector: "src-1:sqli-check",
          content_sha256: HASH_A,
          feedback_json: makeFeedback("failure"),
          created_at: "2026-12-28T08:00:00.000Z",
        },
      ];
    }
    if (q.includes("FROM audit_logs")) {
      executedAuditParams.push(values);
      const flatActions = values.flatMap((v) => (Array.isArray(v) ? v : [v]));
      const hasPlatformApi = q.includes("platform_api.operation_called") || flatActions.includes("platform_api.operation_called");
      if (q.includes("action = ?") && values.includes("platform_api.operation_called")) {
        return [
          {
            resource_id: jobId,
            action: "platform_api.operation_called",
            result: "ok",
            error_code: null,
            after_json: { operation: "emit_progress", status_code: 200, duration_ms: 35 },
            at: "2026-12-28T08:05:00.000Z",
          },
        ];
      }
      if (hasPlatformApi) {
        return [
          {
            project_id: projectId,
            resource_id: jobId,
            action: "platform_api.operation_called",
            result: "ok",
            error_code: null,
            after_json: { operation: "emit_progress", status_code: 200, duration_ms: 35 },
            at: "2026-12-28T08:05:00.000Z",
          },
        ];
      }
      return [];
    }
    return [];
  };

  const app = Fastify();
  app.addHook("onRequest", async (req) => {
    req.actor = actor;
  });
  registerSkillObservabilityRoutes(app, { db: mockDb as never });

  try {
    // 1) 全局 summary：跳过 platform_api.operation_called，保留 skill_counts 但清空 skill_items / platform_api_summary
    executedAuditParams.length = 0;
    const gSummaryRes = await app.inject({ method: "GET", url: "/skill-observability?section=summary" });
    assert.equal(gSummaryRes.statusCode, 200, gSummaryRes.body);
    const gSummary = GlobalSkillObservabilitySummarySchema.parse(gSummaryRes.json());
    assert.deepEqual(gSummary.loaded_sections, { core: true, skill_items: false, platform_api: false });
    assert.equal(gSummary.skill_items.length, 0);
    assert.equal(gSummary.platform_api_summary.length, 0);
    assert.equal(gSummary.funnel.unhelpful_jobs, 1);
    assert.equal(gSummary.project_summaries[0]!.unhelpful_count, 1);
    assert.deepEqual(gSummary.skill_counts, {
      total_count: 2,
      attention_count: 1,
      unused_count: 1,
      pull_errors_count: 0,
      unhelpful_feedback_count: 1,
      high_drop_off_count: 0,
    });
    assert.equal(
      executedAuditParams.some((vals) => vals.flat().includes("platform_api.operation_called")),
      false,
      "section=summary 不得查询 platform_api.operation_called",
    );

    // 2) 全局 core：返回 skill_items，仍跳过 platform_api.operation_called
    executedAuditParams.length = 0;
    const gCoreRes = await app.inject({ method: "GET", url: "/skill-observability?section=core" });
    assert.equal(gCoreRes.statusCode, 200, gCoreRes.body);
    const gCore = GlobalSkillObservabilitySummarySchema.parse(gCoreRes.json());
    assert.deepEqual(gCore.loaded_sections, { core: true, skill_items: true, platform_api: false });
    assert.deepEqual(
      gCore.skill_items.map((item) => [item.optimization_signal, item.feedback_unhelpful_count]),
      [["unhelpful_feedback", 1], ["unused_in_catalog", 0]],
    );
    assert.equal(gCore.platform_api_summary.length, 0);
    assert.equal(
      executedAuditParams.some((vals) => vals.flat().includes("platform_api.operation_called")),
      false,
      "section=core 不得查询 platform_api.operation_called",
    );

    // 3) 全局 details：仅返回 platform_api_summary，不包含虚构 job_counts
    executedAuditParams.length = 0;
    const gDetailsRes = await app.inject({ method: "GET", url: "/skill-observability?section=details" });
    assert.equal(gDetailsRes.statusCode, 200, gDetailsRes.body);
    const gDetails = SkillObservabilityDetailsSummarySchema.parse(gDetailsRes.json());
    assert.equal(gDetails.scope, "global");
    assert.deepEqual(gDetails.loaded_sections, { core: false, skill_items: false, platform_api: true });
    assert.equal(gDetails.platform_api_summary.length, 1);
    assert.equal(gDetails.platform_api_summary[0]!.operation, "emit_progress");
    assert.equal("job_counts" in gDetailsRes.json(), false);

    // 4) 单项目 summary / core / details
    executedAuditParams.length = 0;
    const pSummaryRes = await app.inject({ method: "GET", url: `/projects/${projectId}/skill-observability?section=summary` });
    assert.equal(pSummaryRes.statusCode, 200);
    const pSummary = SkillObservabilitySummarySchema.parse(pSummaryRes.json());
    assert.deepEqual(pSummary.loaded_sections, { core: true, skill_items: false, platform_api: false });
    assert.equal(pSummary.skill_items.length, 0);
    assert.equal(pSummary.skill_counts?.attention_count, 1);

    const pDetailsRes = await app.inject({ method: "GET", url: `/projects/${projectId}/skill-observability?section=details` });
    assert.equal(pDetailsRes.statusCode, 200);
    const pDetails = SkillObservabilityDetailsSummarySchema.parse(pDetailsRes.json());
    assert.equal(pDetails.scope, "project");
    assert.equal(pDetails.project_id, projectId);
    assert.equal(pDetails.platform_api_summary.length, 1);

    // 5) 非法 section -> 400
    assert.equal((await app.inject({ method: "GET", url: "/skill-observability?section=bad" })).statusCode, 400);
    assert.equal((await app.inject({ method: "GET", url: `/projects/${projectId}/skill-observability?section=bad` })).statusCode, 400);

    // 6) details 分支保留 404 与 503
    mode = "missing";
    assert.equal((await app.inject({ method: "GET", url: `/projects/${projectId}/skill-observability?section=details` })).statusCode, 404);
    mode = "throw";
    assert.equal((await app.inject({ method: "GET", url: `/projects/${projectId}/skill-observability?section=details` })).statusCode, 503);
    assert.equal((await app.inject({ method: "GET", url: "/skill-observability?section=details" })).statusCode, 503);
  } finally {
    await app.close();
  }
});

test("#2008 computeProjectSkillObservability reads inline skill_observability_meta_json without agent_snapshot_json", () => {
  const projectId = randomUUID();
  const obs = computeProjectSkillObservability({
    projectId,
    samplingSnapshotAt: SNAPSHOT_AT,
    filters: {},
    projectSkillCount: 1,
    projectMemoryCount: 0,
    externalSourceCount: 1,
    externalModuleCount: 2,
    liveReadable: true,
    jobs: [
      {
        id: "j-meta-auth",
        type: "explore",
        transcript_uri: "evidence://1",
        skill_observability_meta_json: {
          authorized: true,
          project_skill_count: 1,
          external_module_count: 2,
        },
      },
      {
        id: "j-meta-no-catalog",
        type: "explore",
        transcript_uri: null,
        skill_observability_meta_json: {
          authorized: true,
          project_skill_count: 0,
          external_module_count: 0,
        },
      },
      {
        id: "j-meta-unauth",
        type: "report",
        transcript_uri: null,
        skill_observability_meta_json: {
          authorized: false,
          project_skill_count: 2,
          external_module_count: 3,
        },
      },
    ],
    usages: [],
  });
  assert.equal(obs.job_counts.total_jobs, 3);
  assert.equal(obs.job_counts.authorized_jobs, 2);
  assert.equal(obs.job_counts.observed_group_jobs, 1);
});
