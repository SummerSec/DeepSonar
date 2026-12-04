import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

const databaseUrl = process.env.TEST_DATABASE_URL;

/**
 * #1321 第一片：只读资格统计只按「独立任务」计负评，并且不触发任何下架动作。
 * 同一任务的多次失败只能算一次；满 5 个独立任务才是候选。
 */
test("#1321 资格统计按独立任务计负评，且不写库", { skip: databaseUrl ? false : "未设置 TEST_DATABASE_URL" }, async () => {
  process.env.AGENT_MODE = "fake";
  const { withKnowledgeDatabase } = await import("../project-knowledge/test-support.js");
  const { registerProjectKnowledgeRoutes } = await import("./routes.js");
  const fastify = (await import("fastify")).default;

  await withKnowledgeDatabase(async (raw) => {
    // SAFETY: 一次性库句柄与连接句柄暴露同一套 tagged-template 接口。
    const db = raw as unknown as typeof import("../../db.js").sql;
    const app = fastify({ logger: false });
    const projectId = randomUUID();
    const actor = {
      type: "user" as const, id: randomUUID(), name: "owner", projectId,
      scopes: ["projects:read", "projects:write", "tasks:read"], role: "operator" as const,
    };
    await app.register(async (instance) => {
      instance.addHook("onRequest", async (request) => { (request as { actor?: unknown }).actor = actor; });
      registerProjectKnowledgeRoutes(instance as never, { db: db as never, recordAudit: async () => {} } as never);
    });
    await app.ready();

    await db`INSERT INTO projects(id,name) VALUES(${projectId},'eligibility')`;
    const canvasId = `elig-${randomUUID()}`;
    await db`INSERT INTO canvases(id,project_id,title) VALUES(${canvasId},${projectId},'eligibility')`;
    const itemId = randomUUID(), versionId = randomUUID();
    const hash = "a".repeat(64);
    await db`INSERT INTO shared_asset_blobs(content_sha256,bytes,content_type,blob_uri)
      VALUES(${hash},2,'application/json',${`test://${hash}`})`;
    await db`INSERT INTO project_knowledge_items(id,project_id,kind,logical_key,title)
      VALUES(${itemId},${projectId},'memory','elig','资格统计')`;
    const mkJob = async (rootId?: string) => {
      const jobId = randomUUID(), attemptId = randomUUID();
      await db`INSERT INTO jobs(id,project_id,canvas_id,type,status,agent_snapshot_json,budget_owner_job_id)
        VALUES(${jobId},${projectId},${canvasId},'explore','succeeded',${db.json({} as never)},${rootId ?? null})`;
      await db`INSERT INTO job_attempts(id,job_id,attempt_no,status,phase,sandbox_id)
        VALUES(${attemptId},${jobId},1,'succeeded','terminal',${`sandbox-${attemptId}`})`;
      return { jobId, attemptId };
    };
    const owner = await mkJob();
    await db`INSERT INTO project_knowledge_versions(id,project_id,item_id,version,content_sha256,
      creator_job_id,creator_attempt_id,sources_json,governance_hash)
      VALUES(${versionId},${projectId},${itemId},1,${hash},${owner.jobId},${owner.attemptId},'[]',${hash})`;
    await db`UPDATE project_knowledge_items SET active_version_id=${versionId},status='active' WHERE id=${itemId}`;

    // 形状与真实入口 feedbackValue() 一致：{outcome, next_action, reason, evidence_refs}。
    // nextAction='retire' 才是「确认采用后评为无用」，revise/reevaluate 属一般失败。
    // #1321：读取时间（created_at）与反馈时间（feedback_json.recorded_at）必须能分别控制——
    // 前者是「什么时候读的」，后者才是「什么时候给出的成功反馈」，两者不能互相顶替。
    const usage = async (job: { jobId: string; attemptId: string }, outcome: string | null,
      reason: string | null = "实测在该项目不适用", nextAction: string | null = "retire",
      options: { recordedAt?: string | null; readDaysAgo?: number } = {}) => {
      const feedback = outcome === null ? null
        : { outcome, ...(nextAction === null ? {} : { next_action: nextAction }), ...(reason === null ? {} : { reason }),
            ...(options.recordedAt === undefined ? { recorded_at: new Date().toISOString() }
              : options.recordedAt === null ? {} : { recorded_at: options.recordedAt }) };
      const readDaysAgo = options.readDaysAgo ?? 0;
      await db`INSERT INTO project_knowledge_usages(project_id,job_id,attempt_id,selector,content_sha256,
        owner_project_id,version_id,feedback_json,created_at)
        VALUES(${projectId},${job.jobId},${job.attemptId},${`s-${randomUUID()}`},${hash},${projectId},${versionId},
          ${feedback === null ? null : db.json(feedback as never)},
          now() - (${readDaysAgo}::int * interval '1 day'))`;
    };

    // 评审 r7：failure + next_action='revise'（建议修订）不是「确认无用」，不得计入淘汰负评。
    for (let i = 0; i < 5; i += 1) await usage(await mkJob(), "failure", "方法要讲清楚", "revise");
    let generalRes = await app.inject({ method: "GET", url: `/projects/${projectId}/knowledge?limit=10` });
    let generalRow = generalRes.json().items.find((entry: { id: string }) => entry.id === itemId);
    assert.equal(generalRow.eligibility.negative_distinct_tasks, 0, "建议修订的失败不得计入淘汰负评");
    // 同一根任务下的 5 个 Job 各失败一次：只算一个独立根任务，不得成为候选。
    for (let i = 0; i < 5; i += 1) await usage(await mkJob(owner.jobId), "failure");
    let res = await app.inject({ method: "GET", url: `/projects/${projectId}/knowledge?limit=10` });
    assert.equal(res.statusCode, 200, res.body);
    let row = res.json().items.find((entry: { id: string }) => entry.id === itemId);
    assert.ok(row, "列表必须返回该条目");
    assert.equal(row.eligibility.negative_distinct_tasks, 1, "同一根的多个 Job 只算一次");

    // 再补 4 个不同根的失败：满 5 个根才候选。
    for (let i = 0; i < 4; i += 1) await usage(await mkJob(), "failure");
    res = await app.inject({ method: "GET", url: `/projects/${projectId}/knowledge?limit=10` });
    row = res.json().items.find((entry: { id: string }) => entry.id === itemId);
    assert.equal(row.eligibility.negative_distinct_tasks, 5);

    // 一次显式正面评价：记录最后确认使用时间，且不改变条目状态。
    await usage(await mkJob(), "success", "实测可用", "reuse");
    res = await app.inject({ method: "GET", url: `/projects/${projectId}/knowledge?limit=10` });
    row = res.json().items.find((entry: { id: string }) => entry.id === itemId);
    // 字段已按 r4 改名：它是「显式成功评价的读记录时间」，不是采用时间。
    assert.ok(typeof row.eligibility.last_success_feedback_at === "string", "成功评价必须记录时间");
    const [item] = await db`SELECT status FROM project_knowledge_items WHERE id=${itemId}`;
    assert.equal(String(item.status), "active", "只读统计不得改动条目状态");

    // 评审 r2：闲置从「启用日与版本落地日的较晚者」起算，旧条目上的版本不继承条目年龄。
    const oldItemId = randomUUID(), oldVersionId = randomUUID();
    await db`INSERT INTO project_knowledge_items(id,project_id,kind,logical_key,title,created_at)
      VALUES(${oldItemId},${projectId},'memory','old-elig','老条目', now() - interval '400 days')`;
    await db`INSERT INTO project_knowledge_versions(id,project_id,item_id,version,content_sha256,
      creator_job_id,creator_attempt_id,sources_json,governance_hash)
      VALUES(${oldVersionId},${projectId},${oldItemId},1,${hash},${owner.jobId},${owner.attemptId},'[]',${hash})`;
    await db`UPDATE project_knowledge_items SET active_version_id=${oldVersionId},status='active' WHERE id=${oldItemId}`;
    const oldJob = await mkJob();
    await db`INSERT INTO project_knowledge_usages(project_id,job_id,attempt_id,selector,content_sha256,
      owner_project_id,version_id,feedback_json)
      VALUES(${projectId},${oldJob.jobId},${oldJob.attemptId},${`s-${randomUUID()}`},${hash},${projectId},${oldVersionId},
        ${db.json({ outcome: "failure" } as never)})`;
    res = await app.inject({ method: "GET", url: `/projects/${projectId}/knowledge?limit=20` });
    const oldRow = res.json().items.find((entry: { id: string }) => entry.id === oldItemId);
    assert.equal(oldRow.eligibility.negative_distinct_tasks, 0, "无有效原因的失败不计入淘汰负评");
    assert.equal(oldRow.eligibility.idle_days, 0, "刚发布的版本天数从落地日起算");
    assert.equal(oldRow.eligibility.idle_status, "unproven", "启用日 provisional 时闲置不给确定结论");
    assert.equal(oldRow.eligibility.idle_basis, "provisional");

    // 评审 r6：五个独立根任务的失败，如果都没有有效原因，仍然是 0 票、非候选。
    const bareItemId = randomUUID(), bareVersionId = randomUUID();
    await db`INSERT INTO project_knowledge_items(id,project_id,kind,logical_key,title)
      VALUES(${bareItemId},${projectId},'memory','bare-elig','无原因条目')`;
    await db`INSERT INTO project_knowledge_versions(id,project_id,item_id,version,content_sha256,
      creator_job_id,creator_attempt_id,sources_json,governance_hash)
      VALUES(${bareVersionId},${projectId},${bareItemId},1,${hash},${owner.jobId},${owner.attemptId},'[]',${hash})`;
    await db`UPDATE project_knowledge_items SET active_version_id=${bareVersionId},status='active' WHERE id=${bareItemId}`;
    for (let i = 0; i < 5; i += 1) {
      const job = await mkJob();
      await db`INSERT INTO project_knowledge_usages(project_id,job_id,attempt_id,selector,content_sha256,
        owner_project_id,version_id,feedback_json)
        VALUES(${projectId},${job.jobId},${job.attemptId},${`s-${randomUUID()}`},${hash},${projectId},${bareVersionId},
          ${db.json({ outcome: "failure" } as never)})`;
    }
    res = await app.inject({ method: "GET", url: `/projects/${projectId}/knowledge?limit=20` });
    const bareRow = res.json().items.find((entry: { id: string }) => entry.id === bareItemId);
    assert.equal(bareRow.eligibility.negative_distinct_tasks, 0, "五个无理由失败仍为 0 票");

    // 详情接口同一口径（活跃版本），避免列表与详情给出不同结论。
    const detailRes = await app.inject({ method: "GET", url: `/projects/${projectId}/knowledge/${itemId}` });
    assert.equal(detailRes.statusCode, 200, detailRes.body);
    const detailEligibility = detailRes.json().eligibility;
    // 同一 item 此时已有 5 条独立根任务的负评，详情必须与列表给出同一结论（不写死数字）。
    const listRow = res.json().items.find((entry: { id: string }) => entry.id === itemId);
    assert.equal(detailEligibility.negative_distinct_tasks, listRow.eligibility.negative_distinct_tasks,
      "详情与列表的独立任务负评数必须一致");
    assert.equal(detailEligibility.idle_status, listRow.eligibility.idle_status, "闲置三态也必须一致");
    // #1321 r2：读取时间（created_at）不能当成功反馈时间。
    // 造一个真有区分力的场景：启用日 500 天前、版本 400 天前落地、读取也发生在 400 天前，
    // 但成功反馈是**昨天**写的。正确实现取反馈时间 → not_elapsed；若错用读取时间 → elapsed。
    const longAgo = new Date(Date.now() - 500 * 86_400_000).toISOString();
    const yesterday = new Date(Date.now() - 86_400_000).toISOString();
    // 走 PATCH /global-settings 内部同一个生产合并函数（RulesPatch 是开放记录，scrub 只清理已废弃别名），
    // 不用手拼 JSON —— 这样「平台受管规则补丁」这条路径本身也被覆盖到。
    const { mergeGlobalRulesPatch } = await import("../../core.js");
    const [settingsBefore] = await db<{ rules_json: Record<string, unknown> | null }[]>`
      SELECT rules_json FROM global_settings WHERE id = 'global'`;
    const mergedRules = mergeGlobalRulesPatch(settingsBefore?.rules_json ?? {}, {
      knowledge_retirement_enabled_at: longAgo,
    });
    assert.ok("knowledge_retirement_enabled_at" in mergedRules, "受管规则合并不得擦掉启用日字段");
    await db`UPDATE global_settings SET rules_json = ${db.json(mergedRules as never)} WHERE id = 'global'`;
    // 评审 r5：要让「误用读取时间」真的产出 elapsed，版本必须在 INSERT 时就带历史 created_at
    // （UPDATE 会被不可变触发器拒绝，INSERT 不受限）。这里用独立条目 + 独立版本：
    // 启用日 500 天前、版本 400 天前落地、读取在 400 天前、成功反馈写在昨天。
    const legacyItemId = randomUUID(), legacyVersionId = randomUUID();
    await db`INSERT INTO project_knowledge_items(id,project_id,kind,logical_key,title)
      VALUES(${legacyItemId},${projectId},'memory',${`legacy-${randomUUID()}`},'旧版本知识')`;
    await db`INSERT INTO project_knowledge_versions(id,project_id,item_id,version,content_sha256,
      creator_job_id,creator_attempt_id,sources_json,governance_hash,created_at)
      VALUES(${legacyVersionId},${projectId},${legacyItemId},1,${hash},${owner.jobId},${owner.attemptId},'[]',${hash},
             now() - interval '400 days')`;
    await db`UPDATE project_knowledge_items SET active_version_id=${legacyVersionId},status='active' WHERE id=${legacyItemId}`;
    const legacyReader = await mkJob();
    await db`INSERT INTO project_knowledge_usages(project_id,job_id,attempt_id,selector,content_sha256,
      owner_project_id,version_id,feedback_json,created_at)
      VALUES(${projectId},${legacyReader.jobId},${legacyReader.attemptId},${`s-${randomUUID()}`},${hash},
             ${projectId},${legacyVersionId},
             ${db.json({ outcome: "success", next_action: "reuse", adopted: true,
               evidence_refs: [`fact:${randomUUID()}`], recorded_at: yesterday } as never)},
             now() - interval '400 days')`;
    const historicRes = await app.inject({ method: "GET", url: `/projects/${projectId}/knowledge?limit=10` });
    const historicRow = historicRes.json().items.find((entry: { id: string }) => entry.id === legacyItemId);
    assert.equal(historicRow.eligibility.idle_basis, "confirmed");
    assert.equal(historicRow.eligibility.idle_status, "not_elapsed",
      "昨天刚确认采用的旧版本不得判为闲置（评审 r10：仅成功评价不算，必须有采用证据）");
    assert.ok(String(historicRow.eligibility.last_success_feedback_at).startsWith(yesterday.slice(0, 10)));

    // 旧记录只有 feedback_json 没有 recorded_at：没有可信时间，结论必须回到未证实。
    await db`UPDATE project_knowledge_usages SET feedback_json = ${db.json({ outcome: "success", next_action: "reuse" } as never)}
      WHERE project_id = ${projectId} AND version_id = ${versionId} AND feedback_json->>'outcome' = 'success'`;
    const legacyRes = await app.inject({ method: "GET", url: `/projects/${projectId}/knowledge?limit=10` });
    const legacyRow = legacyRes.json().items.find((entry: { id: string }) => entry.id === itemId);
    assert.equal(legacyRow.eligibility.last_success_feedback_at, null, "缺 recorded_at 时不得回显任何成功时间");
    // 评审 r10：负评反馈不再充当「近期使用」，此处 not_elapsed 来自版本落地日仍新；
    // 成功时间本身不可核实，已由上一行断言为 null。
    assert.equal(legacyRow.eligibility.idle_status, "not_elapsed",
      "版本落地日仍新时保持 not_elapsed；成功时间不可核实不等于闲置");

    // #1321 评审：列表投影的「确认采纳」必须与下架统计同源——布尔 true 且带非空证据；
    // JSON 字符串 "true"、或布尔 true 但无证据，都不算采纳。
    const usageItemId = randomUUID(), usageVersionId = randomUUID();
    await db`INSERT INTO project_knowledge_items(id,project_id,kind,logical_key,title)
      VALUES(${usageItemId},${projectId},'memory','usage-stats','使用统计条目')`;
    await db`INSERT INTO project_knowledge_versions(id,project_id,item_id,version,content_sha256,
      creator_job_id,creator_attempt_id,sources_json,governance_hash)
      VALUES(${usageVersionId},${projectId},${usageItemId},1,${hash},${owner.jobId},${owner.attemptId},'[]',${hash})`;
    await db`UPDATE project_knowledge_items SET active_version_id=${usageVersionId},status='active' WHERE id=${usageItemId}`;
    const usageReader = async (feedback: Record<string, unknown>) => {
      const job = await mkJob();
      await db`INSERT INTO project_knowledge_usages(project_id,job_id,attempt_id,selector,content_sha256,
        owner_project_id,version_id,feedback_json)
        VALUES(${projectId},${job.jobId},${job.attemptId},${`s-${randomUUID()}`},${hash},${projectId},${usageVersionId},
          ${db.json(feedback as never)})`;
    };
    // 1) JSON 字符串 "true"：形状像采纳，但不是布尔 true，不得计数。
    await usageReader({ outcome: "success", adopted: "true", evidence_refs: [`fact:${randomUUID()}`] });
    // 2) 布尔 true 但没有证据：不得计数（孤立 adopted 不算确认采纳）。
    await usageReader({ outcome: "success", adopted: true });
    // 3) 布尔 true + 证据：唯一应计入的一次采纳。
    await usageReader({ outcome: "success", adopted: true, evidence_refs: [`fact:${randomUUID()}`] });
    const usageRes = await app.inject({ method: "GET", url: `/projects/${projectId}/knowledge?limit=20` });
    const usageRow = usageRes.json().items.find((entry: { id: string }) => entry.id === usageItemId);
    assert.equal(usageRow.usage.available, true, "统计成功时必须明确可用");
    assert.equal(usageRow.usage.reads, 3, "三次读取都要计入 reads");
    assert.equal(usageRow.usage.adoptions, 1,
      "只有布尔 adopted=true 且带证据的那一次算确认采纳（字符串 true 与无证据都不算）");
    // 历史版本同样带同一口径的统计：详情与版本列表都要能读到，不是只有卡片有。
    const usageDetail = await app.inject({ method: "GET", url: `/projects/${projectId}/knowledge/${usageItemId}` });
    const detailVersion = usageDetail.json().versions[0];
    assert.equal(detailVersion.usage.available, true, "详情里的版本同样给出可用统计");
    assert.equal(detailVersion.usage.reads, 3, "详情里的 reads 与列表同源");
    assert.equal(detailVersion.usage.adoptions, 1, "详情里的 adoptions 与列表同源");
    const usageVersions = await app.inject({ method: "GET", url: `/projects/${projectId}/knowledge/${usageItemId}/versions?limit=10` });
    const listedVersion = usageVersions.json().items[0];
    assert.equal(listedVersion.usage.reads, 3, "分页版本列表同样带 reads");
    assert.equal(listedVersion.usage.adoptions, 1, "分页版本列表同样带 adoptions");
    // 评审：必须证明历史版本拿的是自己的数字，而不是当前版本的。给同一加 v2（2 次读取、0 采纳），
    // 让 v2 成为活跃版本，再用版本 ID 核对详情、用 limit=1 翻到第二页核对 v1。
    const usageV2Id = randomUUID();
    await db`INSERT INTO project_knowledge_versions(id,project_id,item_id,version,content_sha256,
      creator_job_id,creator_attempt_id,sources_json,governance_hash)
      VALUES(${usageV2Id},${projectId},${usageItemId},2,${hash},${owner.jobId},${owner.attemptId},'[]',${hash})`;
    const usageV2Reader = async (feedback: Record<string, unknown>) => {
      const job = await mkJob();
      await db`INSERT INTO project_knowledge_usages(project_id,job_id,attempt_id,selector,content_sha256,
        owner_project_id,version_id,feedback_json)
        VALUES(${projectId},${job.jobId},${job.attemptId},${`s-${randomUUID()}`},${hash},${projectId},${usageV2Id},
          ${db.json(feedback as never)})`;
    };
    await usageV2Reader({ outcome: "success", adopted: true, evidence_refs: [`fact:${randomUUID()}`] });
    await usageV2Reader({ outcome: "success", adopted: true, evidence_refs: [`fact:${randomUUID()}`] });
    await db`UPDATE project_knowledge_items SET active_version_id=${usageV2Id} WHERE id=${usageItemId}`;

    const twoRes = await app.inject({ method: "GET", url: `/projects/${projectId}/knowledge?limit=20` });
    const twoRow = twoRes.json().items.find((entry: { id: string }) => entry.id === usageItemId);
    assert.equal(twoRow.usage.reads, 2, "活跃版本换成 v2 后卡片给 v2 的 reads");
    assert.equal(twoRow.usage.adoptions, 2, "v2 两次确认采纳");

    const twoDetail = await app.inject({ method: "GET", url: `/projects/${projectId}/knowledge/${usageItemId}` });
    const byId = new Map((twoDetail.json().versions as Array<{ id: string; usage: { reads: number; adoptions: number } }>)
      .map((entry) => [entry.id, entry.usage]));
    // 该夹具没有搜索命中记录，hits 必须是已知的 0（不是 null）——命中与阅读/采纳分列。
    assert.deepEqual(byId.get(usageV2Id), { available: true, reads: 2, adoptions: 2, hits: 0 }, "详情里 v2 用自己的计数");
    assert.deepEqual(byId.get(usageVersionId), { available: true, reads: 3, adoptions: 1, hits: 0 }, "详情里 v1 仍用自己的计数");

    const pageOne = await app.inject({ method: "GET", url: `/projects/${projectId}/knowledge/${usageItemId}/versions?limit=1` });
    const pageOneBody = pageOne.json() as { items: Array<{ id: string; usage: { reads: number } }>; next_offset: number | null };
    assert.equal(pageOneBody.items[0]?.id, usageV2Id, "第一页是 v2");
    assert.equal(pageOneBody.next_offset, 1, "还有第二页");
    const pageTwo = await app.inject({ method: "GET", url: `/projects/${projectId}/knowledge/${usageItemId}/versions?limit=1&offset=1` });
    const pageTwoBody = pageTwo.json() as { items: Array<{ id: string; usage: { reads: number; adoptions: number } }> };
    assert.equal(pageTwoBody.items[0]?.id, usageVersionId, "第二页是 v1");
    assert.deepEqual(pageTwoBody.items[0]?.usage, { available: true, reads: 3, adoptions: 1, hits: 0 }, "第二页的 v1 不得拿到 v2 的数字");



    // 评审：异常历史数据不得让整页统计不可用——标量 feedback_json、或 evidence_refs 不是数组，
    // 在只靠 AND 求值顺序的写法下会让 jsonb_array_length 抛错，整块统计退化成不可用。
    const abnormal = async (feedback: unknown) => {
      const job = await mkJob();
      await db`INSERT INTO project_knowledge_usages(project_id,job_id,attempt_id,selector,content_sha256,
        owner_project_id,version_id,feedback_json)
        VALUES(${projectId},${job.jobId},${job.attemptId},${`s-${randomUUID()}`},${hash},${projectId},${usageVersionId},
          ${db.json(feedback as never)})`;
    };
    await abnormal("oops");                                   // 标量字符串
    await abnormal({ adopted: true, evidence_refs: "nope" }); // 证据字段不是数组
    const abnormalRes = await app.inject({ method: "GET", url: `/projects/${projectId}/knowledge?limit=20` });
    const abnormalRow = abnormalRes.json().items.find((entry: { id: string }) => entry.id === usageItemId);
    assert.equal(abnormalRes.statusCode, 200, "异常历史数据不得让列表接口失败");
    // 列表行对应活跃版本（v2），异常行写在 v1，所以可用性在列表上验、计数按版本 ID 验。
    assert.equal(abnormalRow.usage.available, true, "异常历史数据不得把统计降级成不可用");
    assert.equal(abnormalRow.usage.reads, 2, "v2 的读取数不受 v1 的异常行影响");
    const abnormalDetail = await app.inject({ method: "GET", url: `/projects/${projectId}/knowledge/${usageItemId}` });
    const v1Usage = (abnormalDetail.json().versions as Array<{ id: string; usage: { available: boolean; reads: number; adoptions: number } }>)
      .find((entry) => entry.id === usageVersionId)?.usage;
    assert.deepEqual(v1Usage, { available: true, reads: 5, adoptions: 1, hits: 0 },
      "异常行只算读取、不算确认采纳，且不把该版本统计打成不可用");

    await app.close();
  });
});
