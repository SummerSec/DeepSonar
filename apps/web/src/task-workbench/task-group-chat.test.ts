import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { CanvasBroadcastItem, CanvasHumanMessage, CanvasNode, JobSummary } from "../api";
import { InlineJobMessageComposer } from "../components/InlineJobMessageComposer";
import {
  buildGroupChatMembers,
  buildGroupChatRounds,
  buildGroupChatTimeline,
  canOfferParallelHubDispatch,
  createGroupDraftRecipientLock,
  describeHubResumeHint,
  describeHumanMessageTargetStage,
  evaluateGroupDraftRecipientGuard,
  evaluateGroupDraftRequestGuard,
  filterGroupChatTimeline,
  formatHubResumeFeedback,
  formatRoundStatusSummary,
  mergeOptimisticHubJobs,
  parseGroupChatMention,
  reconcileGroupDraftRecipientLock,
  reconcileGroupDraftRequestLock,
  resolveHubMessageTarget,
  resolveNextChannelAfterHubSend,
  waitingRequestVersionForJob,
} from "./task-group-chat-model";
import { GroupTimelineCard } from "./TaskGroupChatViews";

const makeJob = (overrides: Partial<JobSummary> & Pick<JobSummary, "id" | "type" | "status">): JobSummary => ({
  project_id: "proj-1",
  canvas_id: "c-1",
  priority: 50,
  created_at: "2026-12-14T10:00:00.000Z",
  started_at: null,
  finished_at: null,
  role_name: null,
  agent_cli: "pi",
  model: "claude-sonnet",
  runtime_image_key: "deepsonar-audit",
  credential_provider: "anthropic",
  error: null,
  ...overrides,
});

const makeNode = (overrides: Partial<CanvasNode> & Pick<CanvasNode, "id" | "node_type" | "title">): CanvasNode => ({
  job_id: null,
  x: 0,
  y: 0,
  w: 240,
  h: 100,
  status: "running",
  verification_status: null,
  body_json: {},
  updated_at: "2026-12-14T10:00:00.000Z",
  ...overrides,
});

test("buildGroupChatMembers orders Hub first, active workers next, and assigns chronological numeric order to Hubs and Agents", () => {
  const jobs: JobSummary[] = [
    makeJob({ id: "aaaa-1111", type: "role_run", role_name: "audit", status: "succeeded", created_at: "2026-12-14T10:00:00.000Z" }),
    makeJob({ id: "bbbb-2222", type: "role_run", role_name: "audit", status: "running", created_at: "2026-12-14T10:05:00.000Z" }),
    makeJob({ id: "cccc-3333", type: "hub_reason", role_name: "hub", status: "running", created_at: "2026-12-14T10:01:00.000Z" }),
    makeJob({ id: "dddd-4444", type: "role_run", role_name: "verify", status: "waiting_human", created_at: "2026-12-14T10:04:00.000Z" }),
  ];
  const nodes: CanvasNode[] = [
    makeNode({ id: "node-b", node_type: "job", job_id: "bbbb-2222", title: "审计认证模块" }),
    makeNode({ id: "node-d", node_type: "job", job_id: "dddd-4444", title: "复核漏洞", status: "waiting_human" }),
  ];

  const members = buildGroupChatMembers(jobs, nodes);
  assert.deepEqual(
    members.map((m) => [m.handle, m.label, m.sequence, m.status, m.isHub]),
    [
      ["hub-1", "Hub #1", 1, "running", true],
      ["verify-1", "@verify-1", 1, "waiting_human", false],
      ["audit-2", "@audit-2", 2, "running", false],
      ["audit-1", "@audit-1", 1, "succeeded", false],
    ],
  );
  assert.equal(members[2]?.nodeId, "node-b");
  assert.equal(members[1]?.waitingHuman, true);
});

test("buildGroupChatRounds groups each Hub with its dispatched and derived Agents, collapsing inactive rounds", () => {
  const jobs: JobSummary[] = [
    // 第 1 轮：全部已结束（含 worker 派生的 verify_finding）
    makeJob({ id: "hub-1", type: "hub_reason", status: "succeeded", created_at: "2026-12-14T10:00:00.000Z" }),
    makeJob({ id: "w-1a", parent_job_id: "hub-1", type: "explore", role_name: "explore", status: "succeeded", created_at: "2026-12-14T10:01:00.000Z" }),
    makeJob({ id: "w-1b", parent_job_id: "hub-1", type: "audit", role_name: "audit", status: "failed", created_at: "2026-12-14T10:02:00.000Z" }),
    makeJob({ id: "v-1", parent_job_id: "w-1b", type: "verify_finding", role_name: "verify", status: "succeeded", created_at: "2026-12-14T10:15:00.000Z" }),
    // 第 2 轮：Hub 已结束但仍有活跃 Worker，因此整个第 2 轮属于活跃轮次
    makeJob({ id: "hub-2", type: "hub_reason", status: "succeeded", created_at: "2026-12-14T10:10:00.000Z" }),
    makeJob({ id: "w-2a", parent_job_id: "hub-2", type: "audit", role_name: "audit", status: "running", created_at: "2026-12-14T10:11:00.000Z" }),
    makeJob({ id: "w-2b", parent_job_id: "hub-2", type: "explore", role_name: "explore", status: "waiting_human", created_at: "2026-12-14T10:12:00.000Z" }),
    // 无 parent_job_id 的 report（按时间窗归属第 2 轮）与父 Job 未加载的成员（保持未归属，不误挂到新轮次）
    makeJob({ id: "rep-1", parent_job_id: null, type: "report", role_name: "report", status: "succeeded", created_at: "2026-12-14T10:20:00.000Z" }),
    makeJob({ id: "orphan-w", parent_job_id: "unloaded-hub-0", type: "explore", role_name: "explore", status: "succeeded", created_at: "2026-12-14T10:19:00.000Z" }),
  ];

  const members = buildGroupChatMembers(jobs, []);
  const partition = buildGroupChatRounds(members);

  assert.deepEqual(partition.activeRounds.map((r) => r.roundNumber), [2]);
  assert.deepEqual(partition.endedRounds.map((r) => r.roundNumber), [1]);

  const round2 = partition.activeRounds[0]!;
  assert.equal(round2.hub.label, "Hub #2");
  assert.deepEqual(
    round2.members.map((m) => m.label),
    ["Hub #2", "@explore-2", "@audit-2", "@report-1"],
  );
  assert.deepEqual(formatRoundStatusSummary(round2), { text: "1 待人工", tone: "warn" });

  const round1 = partition.endedRounds[0]!;
  assert.equal(round1.hub.label, "Hub #1");
  // v-1 创建时间晚于 hub-2，但通过 parent_job_id -> w-1b -> hub-1 精确归属第 1 轮
  assert.deepEqual(
    round1.members.map((m) => m.label),
    ["Hub #1", "@explore-1", "@audit-1", "@verify-1"],
  );
  assert.deepEqual(formatRoundStatusSummary(round1), { text: "1 异常", tone: "danger" });

  assert.deepEqual(partition.ungroupedActive.map((m) => m.label), []);
  assert.deepEqual(partition.ungroupedEnded.map((m) => m.label), ["@explore-3"]);
});

test("parseGroupChatMention resolves numbered handles, unique bare role handles, and reports ambiguity clearly", () => {
  const members = buildGroupChatMembers(
    [
      makeJob({ id: "hub-1", type: "hub_reason", status: "succeeded", created_at: "2026-12-14T10:00:00.000Z" }),
      makeJob({ id: "a-1", parent_job_id: "hub-1", type: "role_run", role_name: "audit", status: "running", created_at: "2026-12-14T10:01:00.000Z" }),
      makeJob({ id: "a-2", parent_job_id: "hub-1", type: "role_run", role_name: "audit", status: "running", created_at: "2026-12-14T10:02:00.000Z" }),
    ],
    [
      makeNode({ id: "n-a1", node_type: "job", job_id: "a-1", title: "审计 1" }),
      makeNode({ id: "n-a2", node_type: "job", job_id: "a-2", title: "审计 2" }),
    ],
  );

  const ambiguous = parseGroupChatMention("@audit 核对鉴权", members);
  assert.equal(ambiguous.target, null);
  assert.match(ambiguous.error ?? "", /@audit-1、@audit-2/);

  const exact = parseGroupChatMention("@audit-2 核对鉴权", members);
  assert.deepEqual(exact.target, { kind: "job", node_id: "n-a2", jobId: "a-2" });
  assert.equal(exact.error, null);
});

test("parseGroupChatMention defaults to Hub, routes @active worker, binds waiting_human, and rejects @all or ended worker", () => {
  const members = buildGroupChatMembers(
    [
      makeJob({ id: "hub-1", type: "hub_reason", status: "succeeded" }),
      makeJob({ id: "w-run", type: "role_run", role_name: "recon", status: "running" }),
      makeJob({ id: "w-wait", type: "role_run", role_name: "verify", status: "waiting_human" }),
      makeJob({ id: "w-done", type: "role_run", role_name: "audit", status: "succeeded" }),
    ],
    [
      makeNode({ id: "n-run", node_type: "job", job_id: "w-run", title: "侦察" }),
      makeNode({ id: "n-wait", node_type: "job", job_id: "w-wait", title: "验证", status: "waiting_human" }),
    ],
  );

  const defaultHub = parseGroupChatMention("请汇总当前进度", members);
  assert.deepEqual(defaultHub.target, { kind: "hub" });
  assert.equal(defaultHub.body, "请汇总当前进度");
  assert.equal(defaultHub.error, null);

  const directWorker = parseGroupChatMention("@recon 检查 /api/admin", members);
  assert.deepEqual(directWorker.target, { kind: "job", node_id: "n-run", jobId: "w-run" });
  assert.equal(directWorker.body, "检查 /api/admin");
  assert.equal(directWorker.error, null);

  const waitingWorker = parseGroupChatMention("@verify 使用测试账号继续", members);
  assert.deepEqual(waitingWorker.target, { kind: "waiting_request", jobId: "w-wait" });
  assert.equal(waitingWorker.body, "使用测试账号继续");
  assert.equal(waitingWorker.error, null);

  const allBlocked = parseGroupChatMention("@all 全部停下", members);
  assert.equal(allBlocked.target, null);
  assert.match(allBlocked.error ?? "", /不支持 @all/);

  const endedBlocked = parseGroupChatMention("@audit 重查一下", members);
  assert.equal(endedBlocked.target, null);
  assert.match(endedBlocked.error ?? "", /已结束/);

  const unknownBlocked = parseGroupChatMention("@ghost hi", members);
  assert.equal(unknownBlocked.target, null);
  assert.match(unknownBlocked.error ?? "", /未找到成员/);
});

test("parseGroupChatMention routes default, @hub, and current numbered hub to waiting_request, while rejecting historical @hub-N (#1670)", () => {
  const members = buildGroupChatMembers(
    [
      makeJob({ id: "hub-old", type: "hub_reason", status: "succeeded", created_at: "2026-12-16T10:00:00.000Z" }),
      makeJob({ id: "hub-wait", type: "hub_reason", status: "waiting_human", created_at: "2026-12-16T12:20:00.000Z" }),
      makeJob({ id: "w-run", type: "role_run", role_name: "explore", status: "running", created_at: "2026-12-16T12:10:00.000Z" }),
    ],
    [
      makeNode({ id: "n-run", node_type: "job", job_id: "w-run", title: "探索" }),
    ],
  );
  const oldHub = members.find((m) => m.jobId === "hub-old")!;
  const waitHub = members.find((m) => m.jobId === "hub-wait")!;
  assert.equal(oldHub.handle, "hub-1");
  assert.equal(waitHub.handle, "hub-2");

  const plain = parseGroupChatMention("已核对效果，可以继续结案", members);
  assert.deepEqual(plain.target, { kind: "waiting_request", jobId: "hub-wait" });
  assert.equal(plain.member?.jobId, "hub-wait");
  assert.equal(plain.body, "已核对效果，可以继续结案");
  assert.equal(plain.error, null);

  const explicitHub = parseGroupChatMention("@hub 暂不结清，保持阻塞", members);
  assert.deepEqual(explicitHub.target, { kind: "waiting_request", jobId: "hub-wait" });
  assert.equal(explicitHub.member?.jobId, "hub-wait");
  assert.equal(explicitHub.body, "暂不结清，保持阻塞");
  assert.equal(explicitHub.error, null);

  const currentNumberedHub = parseGroupChatMention(`@${waitHub.handle} 明确回复第 2 轮`, members);
  assert.deepEqual(currentNumberedHub.target, { kind: "waiting_request", jobId: "hub-wait" });
  assert.equal(currentNumberedHub.member?.jobId, "hub-wait");
  assert.equal(currentNumberedHub.error, null);

  // 编号历史 Hub 不得静默回退到通用 Hub 或转交另一轮待回复请求
  const historicalHub = parseGroupChatMention(`@${oldHub.handle} 沿用新回复`, members);
  assert.equal(historicalHub.target, null);
  assert.equal(historicalHub.member?.jobId, "hub-old");
  assert.match(historicalHub.error ?? "", /Hub #1（@hub-1）已结束，不会自动转交给通用 Hub 或其他轮次/);

  // 即使没有活跃/等待中的 Hub，编号历史 @hub-1 同样不得静默唤醒通用 Hub
  const onlyEndedHubMembers = buildGroupChatMembers(
    [makeJob({ id: "hub-only-old", type: "hub_reason", status: "succeeded", created_at: "2026-12-16T10:00:00.000Z" })],
    [],
  );
  const endedNumberedHub = parseGroupChatMention("@hub-1 补充方向", onlyEndedHubMembers);
  assert.equal(endedNumberedHub.target, null);
  assert.match(endedNumberedHub.error ?? "", /不会自动转交给通用 Hub 或其他轮次/);

  // 活跃但非待人工的编号 @hub-2 也必须拒绝（服务端通用 hub 通道不锁定单轮，须由用户明确选用无编号 @hub）
  const runningHubMembers = buildGroupChatMembers(
    [
      makeJob({ id: "hub-r1", type: "hub_reason", status: "succeeded", created_at: "2026-12-16T10:00:00.000Z" }),
      makeJob({ id: "hub-r2", type: "hub_reason", status: "running", created_at: "2026-12-16T10:10:00.000Z" }),
    ],
    [],
  );
  const numberedRunningHub = parseGroupChatMention("@hub-2 只发给第 2 轮", runningHubMembers);
  assert.equal(numberedRunningHub.target, null);
  assert.equal(numberedRunningHub.member?.jobId, "hub-r2");
  assert.match(numberedRunningHub.error ?? "", /编号仅用于展示.*改用无编号 @hub/);

  const unnumberedRunningHub = parseGroupChatMention("@hub 明确发给当前轮", runningHubMembers);
  assert.deepEqual(unnumberedRunningHub.target, { kind: "hub" });
  assert.equal(unnumberedRunningHub.error, null);

  const activeWorker = parseGroupChatMention("@explore 继续查接口", members);
  assert.deepEqual(activeWorker.target, { kind: "job", node_id: "n-run", jobId: "w-run" });
  assert.equal(activeWorker.error, null);
});

test("GroupDraftRecipientLock blocks silent rebinding when pagination shifts numbered @ handles or introduces ambiguity", () => {
  const jobA = makeJob({ id: "job-aaaa-1111", type: "audit", role_name: "audit", status: "running", created_at: "2026-12-16T10:10:00.000Z" });
  const jobB = makeJob({ id: "job-bbbb-2222", type: "audit", role_name: "audit", status: "running", created_at: "2026-12-16T10:00:00.000Z" });
  const nodes: CanvasNode[] = [
    makeNode({ id: "node-a", node_type: "job", job_id: jobA.id, title: "审计 A" }),
    makeNode({ id: "node-b", node_type: "job", job_id: jobB.id, title: "审计 B" }),
  ];

  // 第一页仅加载 A：A 展示为 @audit-1，锁定不可变 jobId = jobA.id
  const page1Members = buildGroupChatMembers([jobA], nodes);
  const memberAOnPage1 = page1Members[0]!;
  assert.equal(memberAOnPage1.handle, "audit-1");
  const lockA = createGroupDraftRecipientLock(memberAOnPage1);

  // 翻旧页追加更早的活跃成员 B：B 变为 @audit-1，A 变为 @audit-2
  const page2Members = buildGroupChatMembers([jobA, jobB], nodes);
  const mentionAfterPage2 = parseGroupChatMention("@audit-1 仅发给合成成员 A", page2Members);
  assert.equal(mentionAfterPage2.member?.jobId, jobB.id);

  // 锁不得因成员重编号而静默改绑到 B
  const keptLock = reconcileGroupDraftRecipientLock({ current: lockA, mention: mentionAfterPage2 });
  assert.equal(keptLock?.jobId, jobA.id);

  const guard = evaluateGroupDraftRecipientGuard({
    lock: keptLock,
    mention: mentionAfterPage2,
    members: page2Members,
  });
  assert.equal(guard.blocked, true);
  if (guard.blocked) {
    assert.equal(guard.locked.jobId, jobA.id);
    assert.equal(guard.originalMember?.jobId, jobA.id);
    assert.equal(guard.originalMember?.handle, "audit-2");
    assert.equal(guard.resolvedMember?.jobId, jobB.id);
    assert.equal(guard.canSwitchBackToOriginal, true);
    assert.equal(guard.canConfirmResolved, true);
  }

  // 简写 @audit 锁定 A 后出现第二个活跃 audit：必须阻断并允许一键切回 @audit-2
  const bareLock = createGroupDraftRecipientLock(memberAOnPage1, "@audit");
  const ambiguousMention = parseGroupChatMention("@audit 仅发给 A", page2Members);
  const ambiguousGuard = evaluateGroupDraftRecipientGuard({
    lock: reconcileGroupDraftRecipientLock({ current: bareLock, mention: ambiguousMention }),
    mention: ambiguousMention,
    members: page2Members,
  });
  assert.equal(ambiguousGuard.blocked, true);
  if (ambiguousGuard.blocked) {
    assert.equal(ambiguousGuard.canSwitchBackToOriginal, true);
    assert.equal(ambiguousGuard.canConfirmResolved, false);
    assert.equal(ambiguousGuard.originalMember?.handle, "audit-2");
  }
});

test("#2068 未翻页时群聊可用摘要中的发现链接，事实节点不继承该入口", () => {
  const nodes = ["finding", "fact"].map((node_type, i) => makeNode({
    id: "later-" + i, node_type: node_type as "finding" | "fact", title: "第 51 条",
    body_json: { finding_id: "51f07274-e9bb-4e8b-a7bc-6ce3e32b6092" },
  }));
  const entries = buildGroupChatTimeline({ messages: [], broadcasts: [], nodes, members: [] });
  const links = entries.flatMap(entry => entry.kind === "milestone" && entry.findingId ? [entry.findingId] : []);
  assert.deepEqual(links, ["51f07274-e9bb-4e8b-a7bc-6ce3e32b6092"]);
});

test("buildGroupChatTimeline aggregates human messages, grouped broadcasts, interventions, and milestones in order", () => {
  const members = buildGroupChatMembers(
    [
      makeJob({ id: "j-hub", type: "hub_reason", status: "running" }),
      makeJob({ id: "j-recon", type: "role_run", role_name: "recon", status: "running" }),
      makeJob({ id: "j-audit", type: "role_run", role_name: "audit", status: "running" }),
    ],
    [],
  );
  const messages: CanvasHumanMessage[] = [{
    id: "m-1",
    canvas_id: "c-1",
    human_node_id: "hn-1",
    target_kind: "hub",
    target_node_id: null,
    target_job_id: "j-hub",
    body: "先查认证接口",
    status: "acknowledged",
    planned_at: "2026-12-14T10:01:00.000Z",
    delivered_at: "2026-12-14T10:01:01.000Z",
    acknowledged_at: "2026-12-14T10:01:05.000Z",
    ack_summary: "已安排 recon",
    error: null,
    attachments: [],
  }];
  const broadcasts: CanvasBroadcastItem[] = [
    {
      id: "b-1",
      source_job_id: "j-recon",
      source_node_id: "fact-1",
      target_job_id: "j-audit",
      target_node_id: "n-audit",
      target_node_type: "job",
      target_node_title: "审计",
      target_role: "audit",
      target_role_kind: "worker",
      attempt: 1,
      source_node_type: "fact",
      delivery_status: "injected",
      title: "发现未鉴权管理接口",
      error: null,
      planned_at: "2026-12-14T10:02:00.000Z",
      delivered_at: "2026-12-14T10:02:01.000Z",
    },
    {
      id: "b-2",
      source_job_id: "j-recon",
      source_node_id: "fact-1",
      target_job_id: "j-hub",
      target_node_id: "n-hub",
      target_node_type: "job",
      target_node_title: "Hub",
      target_role: "hub",
      target_role_kind: "hub",
      attempt: 1,
      source_node_type: "fact",
      delivery_status: "planned",
      title: "发现未鉴权管理接口",
      error: null,
      planned_at: "2026-12-14T10:02:01.000Z",
      delivered_at: null,
    },
  ];
  const nodes: CanvasNode[] = [
    makeNode({
      id: "req-1",
      node_type: "human",
      job_id: "j-audit",
      title: "需要测试凭证",
      status: "open",
      body_json: { reason: "请提供低权限测试账号" },
      updated_at: "2026-12-14T10:03:00.000Z",
    }),
    makeNode({
      id: "find-node-1",
      node_type: "finding",
      job_id: "j-audit",
      title: "管理后台未授权访问",
      status: "confirmed",
      body_json: { severity: "high", verify_status: "confirmed", summary: "直接访问 /admin 返回 200" },
      updated_at: "2026-12-14T10:04:00.000Z",
    }),
    makeNode({
      id: "seed-node-1",
      node_type: "finding",
      title: "只读历史种子",
      body_json: { origin: "seed", readonly: true },
      updated_at: "2026-12-14T10:00:30.000Z",
    }),
  ];

  const entries = buildGroupChatTimeline({
    messages,
    broadcasts,
    nodes,
    members,
    findingIdByNodeId: new Map([["find-node-1", "finding-uuid-1"]]),
  });
  assert.deepEqual(entries.map((e) => e.kind), ["human", "broadcast", "intervention", "milestone"]);
  assert.equal(entries[1]?.kind === "broadcast" ? entries[1].deliveries.length : 0, 2);
  const broadcast = renderToStaticMarkup(createElement(GroupTimelineCard, {
    entry: entries[1]!, onMentionJob: () => {}, onSelectMember: () => {},
  }));
  assert.match(broadcast, /title="已注入 Agent 会话"/);
  assert.match(broadcast, /title="计划中"/);
  assert.doesNotMatch(broadcast, /已写入会话/);
  assert.equal(entries[3]?.kind === "milestone" ? entries[3].findingId : null, "finding-uuid-1");
  assert.equal(filterGroupChatTimeline(entries, "broadcast", "未鉴权").length, 1);
  assert.equal(filterGroupChatTimeline(entries, "intervention", "凭证").length, 0);
  assert.equal(filterGroupChatTimeline(entries, "intervention", "测试账号").length, 1);
});

test("archived Hub single chat auto-follows newly awakened target_job_id and merges optimistic Hub cleanly", () => {
  const archivedHubJob = makeJob({ id: "hub-old", type: "hub_reason", status: "succeeded", created_at: "2026-12-14T10:00:00.000Z" });
  const optimisticNewHub = makeJob({ id: "hub-new", type: "hub_reason", status: "pending", created_at: "2026-12-14T10:06:00.000Z" });
  const mergedBeforePoll = mergeOptimisticHubJobs([archivedHubJob], [optimisticNewHub]);
  assert.deepEqual(mergedBeforePoll.map((j) => j.id), ["hub-new", "hub-old"]);

  const realNewHub = makeJob({ id: "hub-new", type: "hub_reason", status: "provisioning", created_at: "2026-12-14T10:06:00.000Z" });
  const mergedAfterPoll = mergeOptimisticHubJobs([realNewHub, archivedHubJob], [optimisticNewHub]);
  assert.deepEqual(mergedAfterPoll.map((j) => [j.id, j.status]), [["hub-new", "provisioning"], ["hub-old", "succeeded"]]);

  const members = buildGroupChatMembers([archivedHubJob], []);
  const archivedMember = members[0]!;
  assert.equal(
    resolveNextChannelAfterHubSend({
      currentChannel: "hub-old",
      currentMember: archivedMember,
      sentMessage: { target_kind: "hub", target_job_id: "hub-new" },
    }),
    "hub-new",
  );
  assert.equal(
    resolveNextChannelAfterHubSend({
      currentChannel: "group",
      currentMember: null,
      sentMessage: { target_kind: "hub", target_job_id: "hub-new" },
    }),
    "group",
  );
});

test("human message timeline cards show live target Hub stage and jump button without misrepresenting delivery status", () => {
  const members = buildGroupChatMembers([
    makeJob({ id: "hub-prov", type: "hub_reason", status: "provisioning", created_at: "2026-12-14T10:03:00.000Z" }),
    makeJob({ id: "hub-pend", type: "hub_reason", status: "pending", created_at: "2026-12-14T10:02:00.000Z" }),
    makeJob({ id: "worker-run", type: "explore", role_name: "Explore", status: "running", created_at: "2026-12-14T10:01:00.000Z" }),
    makeJob({ id: "hub-done", type: "hub_reason", status: "succeeded", created_at: "2026-12-14T10:00:00.000Z" }),
  ], []);
  const byId = new Map(members.map((m) => [m.jobId, m]));

  const provStage = describeHumanMessageTargetStage({
    message: { target_kind: "hub", target_job_id: "hub-prov" },
    targetMember: byId.get("hub-prov") ?? null,
  });
  assert.equal(provStage?.label, "Hub #3 准备沙箱中");
  assert.equal(provStage?.openLabel, "查看 Hub 实时流");
  assert.equal(provStage?.active, true);

  const pausedStage = describeHumanMessageTargetStage({
    message: { target_kind: "hub", target_job_id: "hub-pend" },
    targetMember: byId.get("hub-pend") ?? null,
    canvasPaused: true,
  });
  assert.equal(pausedStage?.label, "Hub #2 待调度（任务已暂停）");
  assert.equal(pausedStage?.tone, "paused");

  const pausedActiveWorkerStage = describeHumanMessageTargetStage({
    message: { target_kind: "job", target_job_id: "worker-run", canvas_paused: true },
    targetMember: byId.get("worker-run") ?? null,
    canvasPaused: true,
  });
  assert.equal(pausedActiveWorkerStage?.label, "@explore-1 运行中（任务已暂停）");
  assert.equal(pausedActiveWorkerStage?.tone, "active");

  const doneStage = describeHumanMessageTargetStage({
    message: { target_kind: "hub", target_job_id: "hub-done" },
    targetMember: byId.get("hub-done") ?? null,
  });
  assert.equal(doneStage?.label, "Hub #1 已结束（已完成）");
  assert.equal(doneStage?.openLabel, "查看该轮对话");
  assert.equal(doneStage?.active, false);

  const [entry] = buildGroupChatTimeline({
    messages: [{
      id: "m-prov",
      canvas_id: "c-1",
      human_node_id: "hn-prov",
      target_kind: "hub",
      target_node_id: null,
      target_job_id: "hub-prov",
      body: "补充排查 /api/v2/admin",
      status: "planned",
      planned_at: "2026-12-14T10:10:00.000Z",
      delivered_at: null,
      acknowledged_at: null,
      ack_summary: null,
      error: null,
      attachments: [],
    }],
    broadcasts: [],
    nodes: [],
    members,
  });
  const html = renderToStaticMarkup(createElement(GroupTimelineCard, {
    entry: entry!,
    onMentionJob: () => {},
    onSelectMember: () => {},
  }));
  assert.match(html, /等待注入/);
  assert.match(html, /Hub #3 准备沙箱中/);
  assert.match(html, /查看 Hub 实时流/);
  assert.match(html, /title="等待注入会话"/);
  assert.doesNotMatch(html, /已写入会话|等待 Agent 确认|Agent 确认摘要|is-acknowledged/);
  assert.ok(entry?.kind === "human");
  for (const [status, reason, hint] of [
    ["planned", "no_active_attempt", "等待注入会话 · 目标当前没有活跃运行"],
    ["planned", "runtime_unavailable", "等待注入会话 · 会话尚未就绪"],
    ["planned", "resume_pending", "等待注入会话 · 等待会话恢复"],
    ["failed", "planned_timeout", "投递失败 · 10 分钟内未能开始投递"],
    ["unknown", "runtime_unavailable", "投递结果未知"],
    ["injected", "no_active_attempt", "已注入会话，等待 Agent 确认"],
    ["acknowledged", undefined, "Agent 已确认"],
  ] as const) {
    const card = renderToStaticMarkup(createElement(GroupTimelineCard, {
      entry: { ...entry, message: { ...entry.message, status, delivery_blocked_reason: reason } },
      onMentionJob: () => {}, onSelectMember: () => {},
    }));
    assert.ok(card.includes(`title="${hint}"`), status);
    if (status !== "injected") assert.doesNotMatch(card, /已写入会话|等待 Agent 确认/);
  }
});

test("group chat timeline cards disable flex-shrink so overflow:hidden never collapses card height", () => {
  const interactionsCss = readFileSync(new URL("../interactions.css", import.meta.url), "utf8");
  const chatCardRule = interactionsCss.slice(
    interactionsCss.indexOf(".ds-chat-card {"),
    interactionsCss.indexOf(".ds-chat-card--human {"),
  );
  assert.match(chatCardRule, /flex-shrink:\s*0/);
  const chatRoundRule = interactionsCss.slice(
    interactionsCss.indexOf(".ds-chat-round {"),
    interactionsCss.indexOf(".ds-chat-round.is-ended {"),
  );
  assert.match(chatRoundRule, /flex-shrink:\s*0/);
  const chatShellRule = interactionsCss.slice(
    interactionsCss.indexOf(".ds-chat-shell {"),
    interactionsCss.indexOf("@media (max-width: 820px)"),
  );
  assert.match(chatShellRule, /min-width:\s*0/);

  const groupChatSource = readFileSync(new URL("./TaskGroupChat.tsx", import.meta.url), "utf8");
  const groupChatRailSource = readFileSync(new URL("./TaskGroupChatRail.tsx", import.meta.url), "utf8");
  assert.match(groupChatRailSource, /aria-label="收起成员栏"/);
  assert.match(groupChatSource, /aria-label="展开成员栏"/);
  assert.match(groupChatRailSource, /ds-chat-rail-selection/);
  assert.match(groupChatRailSource, /ds-chat-member-status/);
  assert.match(groupChatRailSource, /ds-chat-round-toggle/);
  assert.match(groupChatSource, /handoffEndedMemberToHub/);
  assert.match(groupChatSource, /formatHumanMessageSubmitFeedback/);

  const composerSource = readFileSync(new URL("../components/InlineJobMessageComposer.tsx", import.meta.url), "utf8");
  assert.match(composerSource, /带此成员上下文转交 Hub/);
  assert.match(composerSource, /formatHumanMessageSubmitFeedback/);
  assert.match(groupChatSource, /授权并行增派给 Hub/);
  assert.match(composerSource, /授权并行增派给 Hub/);
});

test("canOfferParallelHubDispatch is opt-in and only offered for Hub targets when active workers exist without waiting_human or pause", () => {
  assert.equal(canOfferParallelHubDispatch({
    targetKind: "hub",
    hasActiveHub: false,
    activeWorkerCount: 1,
    hasWaitingHuman: false,
    executionPaused: false,
  }), true);
  assert.equal(canOfferParallelHubDispatch({
    targetKind: "hub",
    hasActiveHub: true,
    activeWorkerCount: 1,
    hasWaitingHuman: false,
    executionPaused: false,
  }), false);
  assert.equal(canOfferParallelHubDispatch({
    targetKind: "hub",
    hasActiveHub: false,
    activeWorkerCount: 0,
    hasWaitingHuman: false,
    executionPaused: false,
  }), false);
  assert.equal(canOfferParallelHubDispatch({
    targetKind: "hub",
    hasActiveHub: false,
    activeWorkerCount: 1,
    hasWaitingHuman: true,
    executionPaused: false,
  }), false);
  assert.equal(canOfferParallelHubDispatch({
    targetKind: "hub",
    hasActiveHub: false,
    activeWorkerCount: 1,
    hasWaitingHuman: false,
    executionPaused: true,
  }), false);
  assert.equal(canOfferParallelHubDispatch({
    targetKind: "job",
    hasActiveHub: false,
    activeWorkerCount: 1,
    hasWaitingHuman: false,
    executionPaused: false,
  }), false);
});

test("dual-mode Hub target builder and archived Hub composer expose fresh vs resume selection honestly", () => {
  const sourceId = "11111111-1111-4111-8111-111111111111";
  assert.deepEqual(
    resolveHubMessageTarget({ hasActiveHub: true, mode: "resume", resumeFromJobId: sourceId }),
    { kind: "hub" },
  );
  assert.deepEqual(
    resolveHubMessageTarget({ hasActiveHub: false, mode: "fresh", resumeFromJobId: sourceId }),
    { kind: "hub", hub_mode: "fresh" },
  );
  assert.deepEqual(
    resolveHubMessageTarget({ hasActiveHub: false, mode: "resume", resumeFromJobId: sourceId }),
    { kind: "hub", hub_mode: "resume", resume_from_job_id: sourceId },
  );

  assert.match(describeHubResumeHint("pi"), /原生续接优先/);
  assert.match(describeHubResumeHint("dsh"), /摘录续接.*DSH/);
  const nativeFeedback = formatHubResumeFeedback({
    source_job_id: sourceId,
    mode: "restricted_native",
    status: "supported",
    reason: "text_history_only",
    scope: "selected_hub_only",
  }) ?? "";
  assert.match(nativeFeedback, /原生受限对话续接/);
  assert.match(nativeFeedback, /仅导入该历史 Hub 自身记录，不含其他成员或轮次/);
  assert.doesNotMatch(nativeFeedback, /将在新容器启动/);
  const excerptFeedback = formatHubResumeFeedback({
    source_job_id: sourceId,
    mode: "structured_excerpt",
    status: "unsupported",
    reason: "adapter_has_no_persistent_resume",
    scope: "selected_hub_only",
  }) ?? "";
  assert.match(excerptFeedback, /结构化摘录续接.*adapter_has_no_persistent_resume/);
  assert.match(excerptFeedback, /仅导入该历史 Hub 自身记录，不含其他成员或轮次/);
  assert.doesNotMatch(excerptFeedback, /将在新容器启动/);

  const piHtml = renderToStaticMarkup(createElement(InlineJobMessageComposer, {
    canvasId: "c-1",
    projectId: "p-1",
    jobId: sourceId,
    jobType: "hub_reason",
    jobStatus: "succeeded",
    agentCli: "pi",
    allowWakeHub: true,
  }));
  assert.match(piHtml, /续接此 Hub（11111111）/);
  assert.match(piHtml, /新开干净 Hub/);
  assert.match(piHtml, /原生续接优先/);
  assert.doesNotMatch(piHtml, /<select/i);

  const dshHtml = renderToStaticMarkup(createElement(InlineJobMessageComposer, {
    canvasId: "c-1",
    projectId: "p-1",
    jobId: sourceId,
    jobType: "hub_reason",
    jobStatus: "succeeded",
    agentCli: "dsh",
    allowWakeHub: true,
  }));
  assert.match(dshHtml, /DSH 不支持原生会话导入/);
});

test("evaluateGroupDraftRequestGuard and waitingRequestVersionForJob detect A->B replacement, revision bump, and wait-ended (#1670)", () => {
  const openA = makeNode({ id: "h-a", node_type: "human", job_id: "hub-1", status: "open", title: "问题 A", updated_at: "2026-12-16T12:00:00.000Z" });
  const openB = makeNode({ id: "h-b", node_type: "human", job_id: "hub-1", status: "open", title: "问题 B", updated_at: "2026-12-16T12:05:00.000Z" });
  assert.equal(waitingRequestVersionForJob([openA], "hub-1"), "h-a:2026-12-16T12:00:00.000Z");
  assert.notEqual(
    waitingRequestVersionForJob([openA], "hub-1"),
    waitingRequestVersionForJob([openB], "hub-1"),
  );
  assert.equal(waitingRequestVersionForJob([openA], null), undefined);

  const lockA = { jobId: "hub-1", request: { jobId: "hub-1", request_id: "req-a", expected_revision: 0 } };
  assert.deepEqual(
    evaluateGroupDraftRequestGuard({
      lock: lockA,
      hasDraftContent: true,
      waitingRequestJobId: "hub-1",
      boundTarget: { kind: "request", request_id: "req-a", expected_revision: 0 },
    }),
    { blocked: false, kind: "none" },
  );
  assert.deepEqual(
    evaluateGroupDraftRequestGuard({
      lock: lockA,
      hasDraftContent: true,
      waitingRequestJobId: "hub-1",
      boundTarget: { kind: "request", request_id: "req-b", expected_revision: 0 },
    }),
    { blocked: true, kind: "changed" },
  );
  assert.deepEqual(
    evaluateGroupDraftRequestGuard({
      lock: lockA,
      hasDraftContent: true,
      waitingRequestJobId: "hub-1",
      boundTarget: { kind: "request", request_id: "req-a", expected_revision: 1 },
    }),
    { blocked: true, kind: "changed" },
  );
  assert.deepEqual(
    evaluateGroupDraftRequestGuard({
      lock: lockA,
      hasDraftContent: true,
      waitingRequestJobId: "hub-2",
      boundTarget: { kind: "request", request_id: "req-b", expected_revision: 0 },
    }),
    { blocked: true, kind: "changed" },
  );
  assert.deepEqual(
    evaluateGroupDraftRequestGuard({
      lock: { jobId: "hub-1", request: null },
      hasDraftContent: true,
      waitingRequestJobId: null,
      boundTarget: null,
    }),
    { blocked: true, kind: "ended" },
  );
  assert.deepEqual(
    evaluateGroupDraftRequestGuard({
      lock: lockA,
      hasDraftContent: false,
      waitingRequestJobId: null,
      boundTarget: null,
    }),
    { blocked: false, kind: "none" },
  );

  // #1670 [P2]: 首次读取 A 尚未返回时（request === null），同 Job 节点版本提示从 A 变为 B，
  // 必须锁死 hintChanged，拒绝把晚到的 B 自动写入旧草稿锁，且评估为 blocked(changed)。
  const pendingLockA = reconcileGroupDraftRequestLock({
    current: null,
    hasDraftContent: true,
    waitingRequestJobId: "hub-1",
    versionHint: "h-a:2026-12-16T12:00:00.000Z",
    boundTarget: null,
  });
  assert.deepEqual(pendingLockA, {
    jobId: "hub-1",
    versionHint: "h-a:2026-12-16T12:00:00.000Z",
    hintChanged: false,
    request: null,
  });
  const switchedPendingLock = reconcileGroupDraftRequestLock({
    current: pendingLockA,
    hasDraftContent: true,
    waitingRequestJobId: "hub-1",
    versionHint: "h-b:2026-12-16T12:05:00.000Z",
    boundTarget: null,
  });
  assert.equal(switchedPendingLock?.hintChanged, true);
  assert.equal(switchedPendingLock?.request, null);
  const afterBLoaded = reconcileGroupDraftRequestLock({
    current: switchedPendingLock,
    hasDraftContent: true,
    waitingRequestJobId: "hub-1",
    versionHint: "h-b:2026-12-16T12:05:00.000Z",
    boundTarget: { kind: "request", request_id: "req-b", expected_revision: 0 },
  });
  assert.equal(afterBLoaded?.request, null, "版本提示已变化时不得将 B 自动补进旧锁");
  assert.deepEqual(
    evaluateGroupDraftRequestGuard({
      lock: afterBLoaded,
      hasDraftContent: true,
      waitingRequestJobId: "hub-1",
      versionHint: "h-b:2026-12-16T12:05:00.000Z",
      boundTarget: { kind: "request", request_id: "req-b", expected_revision: 0 },
    }),
    { blocked: true, kind: "changed" },
  );
});
