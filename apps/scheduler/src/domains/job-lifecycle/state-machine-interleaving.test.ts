import assert from "node:assert/strict";
import test from "node:test";
import { createJobLifecycleApplication } from "./application.js";
import {
  JOB_STATUSES,
  JOB_TRANSITIONS,
  RESUMABLE_JOB_STATUSES,
  TERMINAL_JOB_STATUSES,
  allowedSourcesForTarget,
  canTransition,
  isKnownJobStatus,
  isTerminalJobStatus,
  planJobTransition,
  type JobStatus,
} from "./transition-policy.js";

/** 确定性 32 位 PRNG（Mulberry32），确保万步随机交错在每次 CI 可精确复现。 */
function createSeededRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(rng: () => number, items: readonly T[]): T {
  return items[Math.floor(rng() * items.length)]!;
}

/** 同一执行轮次（未发生 resumable -> pending 重试）内主干流水线的单调阶段序。 */
const FORWARD_PIPELINE_RANK: Partial<Record<JobStatus, number>> = {
  pending: 0,
  claimed: 1,
  provisioning: 2,
  running: 3,
  succeeded: 4,
};

const ACTIVE_CANCELLABLE_STATUSES: readonly JobStatus[] = [
  "pending",
  "claimed",
  "provisioning",
  "running",
  "waiting_human",
];

const RESUMABLE_SET = new Set<JobStatus>(RESUMABLE_JOB_STATUSES);

test("transition-policy 静态图不变量：终态无出边、所有非终态均可达终态、succeeded 仅由 running 进入", () => {
  for (const terminal of TERMINAL_JOB_STATUSES) {
    assert.equal(isTerminalJobStatus(terminal), true);
    assert.deepEqual(JOB_TRANSITIONS[terminal], [], `终态 ${terminal} 不得存在任何出边`);
  }

  for (const status of ACTIVE_CANCELLABLE_STATUSES) {
    assert.equal(
      canTransition(status, "cancelled"),
      true,
      `活跃态 ${status} 必须支持取消优先直达 cancelled`,
    );
  }

  assert.deepEqual(
    allowedSourcesForTarget("succeeded"),
    ["running"],
    "succeeded 必须仅能由 running 单一合法入口进入",
  );

  // BFS 验证每个状态在有限步内都能到达至少一个合法终态（不存在死锁/陷阱子图）。
  for (const start of JOB_STATUSES) {
    const visited = new Set<JobStatus>([start]);
    const queue: JobStatus[] = [start];
    let reachesTerminal = isTerminalJobStatus(start);
    while (queue.length > 0 && !reachesTerminal) {
      const current = queue.shift()!;
      for (const next of JOB_TRANSITIONS[current]) {
        assert.equal(isKnownJobStatus(next), true);
        if (isTerminalJobStatus(next)) {
          reachesTerminal = true;
          break;
        }
        if (!visited.has(next)) {
          visited.add(next);
          queue.push(next);
        }
      }
    }
    assert.equal(reachesTerminal, true, `状态 ${start} 必须可达合法终态，不得存在孤立死循环`);
  }
});

test("10,000 步固定种子随机交错探索：终态不可复活、取消优先、单调迁移与合法收口不变量", () => {
  const TOTAL_STEPS = 10_000;
  const SLOT_COUNT = 24;
  const rng = createSeededRng(0x20261224);

  interface JobSlot {
    id: string;
    status: JobStatus;
    epoch: number;
    maxPipelineRankInEpoch: number;
    cancelRequested: boolean;
    terminalReachedAtStep: number | null;
    terminalStatus: JobStatus | null;
    lateAttemptsAfterTerminal: number;
  }

  let nextJobSeq = 1;
  const createSlot = (): JobSlot => ({
    id: `job-${nextJobSeq++}`,
    status: "pending",
    epoch: 0,
    maxPipelineRankInEpoch: FORWARD_PIPELINE_RANK.pending!,
    cancelRequested: false,
    terminalReachedAtStep: null,
    terminalStatus: null,
    lateAttemptsAfterTerminal: 0,
  });

  const slots: JobSlot[] = Array.from({ length: SLOT_COUNT }, () => createSlot());

  const observedStatuses = new Set<JobStatus>(["pending"]);
  const observedLegalEdges = new Set<string>();
  let acceptedTransitions = 0;
  let rejectedTransitions = 0;
  let postTerminalRejections = 0;
  let cancelPreemptions = 0;
  let completedLifecycles = 0;

  for (let step = 0; step < TOTAL_STEPS; step += 1) {
    const slot = slots[Math.floor(rng() * slots.length)]!;

    // 已经历终态并验证过若干迟到回调的槽位重新放入新 Job，持续施压多轮完整生命周期。
    if (slot.terminalStatus !== null && slot.lateAttemptsAfterTerminal >= 6 && rng() < 0.35) {
      completedLifecycles += 1;
      slots[slots.indexOf(slot)] = createSlot();
      continue;
    }

    const before = slot.status;
    assert.equal(isKnownJobStatus(before), true, `step=${step}: 状态必须是已知枚举`);

    // 随机发出取消意图（模拟并发人工/drain 取消请求，保持适中概率以确保深层状态如 waiting_human/timeout/orphan 也被充分探索）
    if (!slot.cancelRequested && !isTerminalJobStatus(before) && rng() < 0.05) {
      slot.cancelRequested = true;
    }

    // 选择本次并发交错动作的目标状态：
    // - 取消意图生效且处于活跃态时，多数模拟并发前向推进以验证取消优先抢占，其余直接调度 cancelled；
    // - 其余情况以较高比例探索合法边（确保全部 20 条边均被覆盖），同时混合全状态随机探测与终态后迟到事件。
    let candidateTarget: JobStatus;
    if (slot.cancelRequested && !isTerminalJobStatus(before)) {
      const legal = JOB_TRANSITIONS[before];
      const forwardCandidates = legal.filter(
        (s) => s !== "cancelled" && s !== "failed" && s !== "timeout" && s !== "orphan",
      );
      if (forwardCandidates.length > 0 && rng() < 0.7) {
        candidateTarget = pick(rng, forwardCandidates);
      } else {
        candidateTarget = "cancelled";
      }
    } else if (!isTerminalJobStatus(before) && rng() < 0.7) {
      const legal = JOB_TRANSITIONS[before];
      // 在非取消态下略降随机直接 cancelled 权重，使状态机能深入探索 running -> waiting_human/timeout/orphan 等分支
      const nonCancel = legal.filter((s) => s !== "cancelled");
      candidateTarget = nonCancel.length > 0 && rng() < 0.85 ? pick(rng, nonCancel) : pick(rng, legal);
    } else {
      candidateTarget = pick(rng, JOB_STATUSES);
    }

    const plan = planJobTransition(candidateTarget);
    const casAllowed = plan.allowedFrom.includes(before);
    const matrixAllowed = canTransition(before, candidateTarget);

    // 不变量 A：策略矩阵与 CAS 允许来源集合必须逐位等价
    assert.equal(
      casAllowed,
      matrixAllowed,
      `step=${step}: canTransition(${before}, ${candidateTarget}) 与 planJobTransition.allowedFrom 不一致`,
    );

    // 不变量 B：终态不可复活
    if (slot.terminalStatus !== null) {
      slot.lateAttemptsAfterTerminal += 1;
      assert.equal(
        casAllowed,
        false,
        `step=${step}: 终态 ${slot.terminalStatus} 收到迟到目标 ${candidateTarget} 必须拒绝复活`,
      );
      assert.equal(slot.status, slot.terminalStatus);
      postTerminalRejections += 1;
      rejectedTransitions += 1;
      continue;
    }

    // 不变量 C：取消优先（模型层一旦已收到取消请求且处于可取消活跃态，不再允许普通推进抢先落地，
    // 除非本次动作本身就是 cancelled 或不可逆的外部失败/中断观测）
    if (
      slot.cancelRequested &&
      casAllowed &&
      ACTIVE_CANCELLABLE_STATUSES.includes(before) &&
      candidateTarget !== "cancelled" &&
      candidateTarget !== "failed" &&
      candidateTarget !== "timeout" &&
      candidateTarget !== "orphan"
    ) {
      cancelPreemptions += 1;
      // 取消优先抢占：落盘 cancelled 而不是继续推进到 claimed/provisioning/running/waiting_human/succeeded
      const cancelPlan = planJobTransition("cancelled");
      assert.equal(cancelPlan.allowedFrom.includes(before), true);
      slot.status = "cancelled";
      slot.terminalStatus = "cancelled";
      slot.terminalReachedAtStep = step;
      observedStatuses.add("cancelled");
      observedLegalEdges.add(`${before}->cancelled`);
      acceptedTransitions += 1;
      continue;
    }

    if (!casAllowed) {
      rejectedTransitions += 1;
      continue;
    }

    // 执行合法 CAS 迁移
    slot.status = candidateTarget;
    acceptedTransitions += 1;
    observedStatuses.add(candidateTarget);
    observedLegalEdges.add(`${before}->${candidateTarget}`);

    // 不变量 D：单调迁移校验
    if (candidateTarget === "pending") {
      // 唯有可恢复状态才能回到 pending 并开启新 epoch
      assert.equal(
        RESUMABLE_SET.has(before),
        true,
        `step=${step}: 非可恢复态 ${before} 不得回退到 pending`,
      );
      slot.epoch += 1;
      slot.maxPipelineRankInEpoch = FORWARD_PIPELINE_RANK.pending!;
    } else {
      const nextRank = FORWARD_PIPELINE_RANK[candidateTarget];
      if (nextRank !== undefined) {
        assert.ok(
          nextRank > slot.maxPipelineRankInEpoch,
          `step=${step}: 同轮 epoch=${slot.epoch} 流水线阶段必须严格单调推进 (${before} -> ${candidateTarget}, maxRank=${slot.maxPipelineRankInEpoch})`,
        );
        slot.maxPipelineRankInEpoch = nextRank;
      }
    }

    // 记录合法终态收口
    if (isTerminalJobStatus(candidateTarget)) {
      if (candidateTarget === "succeeded") {
        assert.equal(before, "running", `step=${step}: succeeded 只能由 running 合法收口`);
      }
      slot.terminalStatus = candidateTarget;
      slot.terminalReachedAtStep = step;
    }
  }

  // 验证 10,000 步探索的覆盖充分性：所有状态与全部合法迁移边均被真实覆盖
  const totalDeclaredEdges = JOB_STATUSES.reduce((acc, s) => acc + JOB_TRANSITIONS[s].length, 0);
  assert.equal(observedStatuses.size, JOB_STATUSES.length, "万步交错必须覆盖全部 10 种 Job 状态");
  assert.equal(
    observedLegalEdges.size,
    totalDeclaredEdges,
    `万步交错必须覆盖全部 ${totalDeclaredEdges} 条合法状态迁移边`,
  );
  assert.ok(acceptedTransitions > 1_000, "有效迁移数应充分覆盖状态机");
  assert.ok(rejectedTransitions > 1_000, "非法迁移拒绝数应充分覆盖防御边界");
  assert.ok(postTerminalRejections > 500, "终态后迟到事件拒绝应充分覆盖");
  assert.ok(cancelPreemptions > 20, "取消优先竞态抢占应充分覆盖");
  assert.ok(completedLifecycles > 100, "应验证足够多完整生命周期收口");
});

test("createJobLifecycleApplication 应用层 CAS 并发交错：取消与完成竞态、冲突重试下零非法迁移", async () => {
  const rng = createSeededRng(0x51a7e10c);
  const stateByJob = new Map<string, JobStatus>();
  const jobIds = Array.from({ length: 12 }, (_, idx) => `app-job-${idx + 1}`);
  for (const id of jobIds) stateByJob.set(id, "pending");

  const app = createJobLifecycleApplication(async (request) => {
    const current = stateByJob.get(request.jobId)!;
    // 模拟 5% 概率的底层数据库序列化冲突（40P01），不得修改内存状态
    if (rng() < 0.05) {
      throw Object.assign(new Error("deadlock detected"), { code: "40P01" });
    }
    if (!request.allowedFrom.includes(current)) return null;
    stateByJob.set(request.jobId, request.to as JobStatus);
    return { id: request.jobId, status: request.to };
  });

  let conflictCount = 0;
  for (let step = 0; step < 2_000; step += 1) {
    const jobId = pick(rng, jobIds);
    const before = stateByJob.get(jobId)!;
    const target = pick(rng, JOB_STATUSES);

    try {
      const updated = await app.transitionJob(jobId, target);
      const after = stateByJob.get(jobId)!;
      if (isTerminalJobStatus(before)) {
        assert.equal(updated, null, `终态 ${before} 绝不得在应用层被迁移到 ${target}`);
        assert.equal(after, before);
      } else if (canTransition(before, target)) {
        assert.deepEqual(updated, { id: jobId, status: target });
        assert.equal(after, target);
      } else {
        assert.equal(updated, null);
        assert.equal(after, before);
      }
    } catch (error) {
      assert.equal((error as { code?: string }).code, "40P01");
      assert.equal(stateByJob.get(jobId), before, "事务冲突回滚后状态不得被污染");
      conflictCount += 1;
    }

    // 终态后模拟新任务入池，持续测试并发收口
    if (isTerminalJobStatus(stateByJob.get(jobId)!) && rng() < 0.25) {
      stateByJob.set(jobId, "pending");
    }
  }

  assert.ok(conflictCount > 10, "应用层交错应实际经历并校验冲突回滚路径");
});
