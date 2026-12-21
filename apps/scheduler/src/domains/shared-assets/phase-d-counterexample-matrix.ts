/**
 * 提案 #1668（docs/SHARED_ASSET_CLASSIFICATION_PROPOSAL.md §10.1）24 组工程反例覆盖注册表。
 *
 * 诚实口径：
 * - 严格区分当前分支可直接运行的检查、依赖 GitHub Actions Linux（PostgreSQL / Docker / kind）的实证、
 *   位于并行阶段 A/B/C PR 的接线断言、以及必须由人类独立标注留出集 / 生产 S3 环境完成的上线硬门。
 * - 任何缺少真实运行证据或人工标注的条目均保持明确未交付/待补齐标记，禁止伪通过。
 */

export const PROPOSAL_COUNTEREXAMPLE_IDS = [
  "01",
  "02",
  "03",
  "03a",
  "04",
  "04a",
  "05",
  "06",
  "07",
  "08",
  "09",
  "10",
  "11",
  "12",
  "13",
  "14",
  "15",
  "16",
  "17",
  "18",
  "19",
  "20",
  "21",
  "22",
] as const;

export type CounterexampleId = (typeof PROPOSAL_COUNTEREXAMPLE_IDS)[number];

export type DeliveryStage = "A" | "B" | "C" | "D";

export type VerificationLayer =
  | "unit"
  | "pg_integration"
  | "docker_real"
  | "kind_k8s_real"
  | "browser_real";

export type CoverageStatus =
  | "covered_in_branch"
  | "covered_in_stacked_pr"
  | "covered_in_ci_runtime"
  | "partial_pending_phase_bc_merge";

export interface CounterexampleAuditEntry {
  id: CounterexampleId;
  summary: string;
  stages: readonly DeliveryStage[];
  status: CoverageStatus;
  layers: readonly VerificationLayer[];
  evidenceFiles: readonly string[];
  honestGap: string | null;
}

export const PHASE_D_COUNTEREXAMPLE_MATRIX: readonly CounterexampleAuditEntry[] = [
  {
    id: "01",
    summary: "空摘要、无目录前缀的普通上传无必填领域且可按名称找到",
    stages: ["A", "D"],
    status: "covered_in_branch",
    layers: ["pg_integration", "browser_real"],
    evidenceFiles: [
      "apps/scheduler/src/shared-assets.integration.test.ts",
      "apps/scheduler/src/shared-asset-phase-d.integration.test.ts",
    ],
    honestGap: "浏览器交互依赖阶段 A Web PR #1733 实测报告补充。",
  },
  {
    id: "02",
    summary: "同一份 API 文档跨双领域复用同一 version_id 且联合检索去重不复制版本",
    stages: ["A", "D"],
    status: "covered_in_branch",
    layers: ["pg_integration"],
    evidenceFiles: [
      "apps/scheduler/src/shared-assets.integration.test.ts",
      "apps/scheduler/src/shared-asset-consistency.integration.test.ts",
      "apps/scheduler/src/shared-asset-phase-d.integration.test.ts",
    ],
    honestGap: null,
  },
  {
    id: "03",
    summary: "仅后缀二进制、伪装扩展名、损坏或加密容器不猜事实且不执行解包",
    stages: ["A", "D"],
    status: "covered_in_branch",
    layers: ["unit"],
    evidenceFiles: [
      "apps/scheduler/src/domains/shared-assets/classification.test.ts",
      "agent-harness/shared-asset-phase-d.test.ts",
    ],
    honestGap: "第 10 版解析线程冷启动与内存上限隔离测试随 PR #1731 收口。",
  },
  {
    id: "03a",
    summary: "仅有建议无确定领域时精确筛选不命中、未确定与建议匹配命中、采纳排除切换准确",
    stages: ["A", "D"],
    status: "covered_in_branch",
    layers: ["unit", "pg_integration", "browser_real"],
    evidenceFiles: [
      "apps/scheduler/src/shared-asset-consistency.integration.test.ts",
      "apps/scheduler/src/domains/shared-assets/phase-d-acceptance.test.ts",
    ],
    honestGap: "浏览器交互在阶段 A Web PR #1733 实测中闭环核验。",
  },
  {
    id: "04",
    summary: "自动规则命中、人工排除、规则升级停用旧建议、撤销与新版本独立识别",
    stages: ["A"],
    status: "covered_in_branch",
    layers: ["unit", "pg_integration"],
    evidenceFiles: [
      "apps/scheduler/src/domains/shared-assets/classification.test.ts",
      "apps/scheduler/src/shared-asset-consistency.integration.test.ts",
    ],
    honestGap: "第 10 版旧建议停用与规则升版路径随 PR #1730/#1731 收口。",
  },
  {
    id: "04a",
    summary: "阶段 A 仅做分类、更正或重算时，前后创建的作业冻结快照与选择修订均不变",
    stages: ["A"],
    status: "covered_in_branch",
    layers: ["pg_integration"],
    evidenceFiles: [
      "apps/scheduler/src/shared-assets.integration.test.ts",
      "apps/scheduler/src/shared-asset-phase-d.integration.test.ts",
    ],
    honestGap: null,
  },
  {
    id: "05",
    summary: "并发分类更正、摘要/正文编辑与后台识别竞争：409 冲突保护与独立 etag 校验",
    stages: ["A", "D"],
    status: "covered_in_branch",
    layers: ["pg_integration", "browser_real"],
    evidenceFiles: [
      "apps/scheduler/src/shared-assets.integration.test.ts",
      "apps/scheduler/src/shared-asset-consistency.integration.test.ts",
    ],
    honestGap: "前端冲突保留草稿与最新 etag 复用在 PR #1733 真浏览器验收复核。",
  },
  {
    id: "06",
    summary: "双领域联合筛选去重、任务仅要接口定义时明确类型优先且找到未知领域接口文件",
    stages: ["B", "D"],
    status: "partial_pending_phase_bc_merge",
    layers: ["unit", "pg_integration"],
    evidenceFiles: [
      "apps/scheduler/src/shared-asset-phase-d.integration.test.ts",
      "PR #1732: apps/scheduler/src/domains/shared-assets/selection-policy.test.ts",
    ],
    honestGap: "目录层双领域联合筛选已在本分支 PG 验证；作业侧 list_shared_assets 排序接线随阶段 B PR 合流后补跑端到端回归。",
  },
  {
    id: "07",
    summary: "同名不同版、同字节跨项目、同项目不同 Finding 不合并且未授权零泄露",
    stages: ["A", "B", "D"],
    status: "covered_in_branch",
    layers: ["pg_integration"],
    evidenceFiles: [
      "apps/scheduler/src/shared-assets.integration.test.ts",
      "apps/scheduler/src/shared-asset-consistency.integration.test.ts",
      "apps/scheduler/src/shared-asset-phase-d.integration.test.ts",
    ],
    honestGap: "作业侧 list_shared_assets 结构化查询零泄露由阶段 B PR 同步覆盖。",
  },
  {
    id: "08",
    summary: "关闭 platform_enabled 后停止新发现与补取，既有冻结副本与引用身份不变",
    stages: ["B", "C", "D"],
    status: "partial_pending_phase_bc_merge",
    layers: ["pg_integration"],
    evidenceFiles: [
      "apps/scheduler/src/shared-asset-phase-d.integration.test.ts",
    ],
    honestGap: "目录停用、新作业排除与既有冻结引用不变已在本分支 PG 验证；运行中 list_shared_assets / request_shared_asset 实时阻断待阶段 B/C 接线合流后并网回归。",
  },
  {
    id: "09",
    summary: "创建任务后升版与改分类：旧快照重试固定原版，按当前配置重跑才重选",
    stages: ["A", "B", "D"],
    status: "partial_pending_phase_bc_merge",
    layers: ["unit", "pg_integration"],
    evidenceFiles: [
      "apps/scheduler/src/shared-asset-phase-d.integration.test.ts",
      "PR #1732: apps/scheduler/src/domains/shared-assets/selection-policy.test.ts",
    ],
    honestGap: "版本冻结与重选一致性已在本分支 PG 覆盖；含分类修订的 rerun.ts 端到端链路随阶段 B 接线 PR 合流验收。",
  },
  {
    id: "10",
    summary: "零必需输入启动零传输，按需补取后仅 1 版本可读，未取用与暂存对来宾不可见",
    stages: ["C", "D"],
    status: "covered_in_ci_runtime",
    layers: ["unit", "docker_real", "kind_k8s_real"],
    evidenceFiles: [
      "agent-harness/shared-asset-delivery-benchmark.mjs",
      "apps/scheduler/src/domains/shared-assets/phase-d-acceptance.test.ts",
      "packages/runtime-sandbox/src/shared-assets-on-demand-isolation.integration.test.ts",
      "packages/runtime-sandbox/src/kubernetes-shared-assets-on-demand.integration.test.ts",
    ],
    honestGap: "真实字节基准与双运行时发布子树隔离已落地；Scheduler request_shared_asset 控制面接线随阶段 C PR 合流联调。",
  },
  {
    id: "11",
    summary: "同 Attempt 并发取同一版本与同键重发只结算一次，预算与字节不重复记账",
    stages: ["C", "D"],
    status: "partial_pending_phase_bc_merge",
    layers: ["unit", "docker_real"],
    evidenceFiles: [
      "agent-harness/shared-asset-delivery-benchmark.mjs",
      "packages/runtime-sandbox/src/shared-assets-on-demand-isolation.integration.test.ts",
      "PR #1734: packages/runtime-sandbox/src/shared-assets-on-demand-volume.test.ts",
    ],
    honestGap: "卷层硬链接幂等与基准去重记账已覆盖；job_attempt_effects 并发事务预留随阶段 C 控制面 PR 补齐。",
  },
  {
    id: "12",
    summary: "错版或 SHA-256 不匹配返回 RepairFeedback 拒绝，修正后接纳结算且会话继续",
    stages: ["C"],
    status: "partial_pending_phase_bc_merge",
    layers: ["unit", "pg_integration"],
    evidenceFiles: [
      "PR #1732: apps/scheduler/src/domains/shared-assets/selection-policy.test.ts",
    ],
    honestGap: "request_shared_asset 的 RepairFeedback（拒绝→反馈→修正→接受）PG 集成链路归阶段 C 控制面 PR 落地后接入阶段 D 总回归。",
  },
  {
    id: "13",
    summary: "中途撤权/隔离/取消/租约过期/旧代回调阻断未交付文件并观测并发撤权来宾可见性",
    stages: ["C", "D"],
    status: "covered_in_ci_runtime",
    layers: ["docker_real", "kind_k8s_real"],
    evidenceFiles: [
      "packages/runtime-sandbox/src/shared-assets-on-demand-isolation.integration.test.ts",
      "packages/runtime-sandbox/src/kubernetes-shared-assets-on-demand.integration.test.ts",
    ],
    honestGap: "Docker 与 kind 来宾侧合成文件并发撤权观测及旧代际隔离已实证；Scheduler 租约/隔离控制面回调随阶段 C PR 合流。",
  },
  {
    id: "14",
    summary: "空间不足、原件暂不可用、摘要不符与写回前崩溃零半成品且 effect_pending 禁自动重放",
    stages: ["C", "D"],
    status: "partial_pending_phase_bc_merge",
    layers: ["docker_real", "kind_k8s_real"],
    evidenceFiles: [
      "packages/runtime-sandbox/src/shared-assets-on-demand-isolation.integration.test.ts",
      "PR #1734: packages/runtime-sandbox/src/shared-assets-on-demand-volume.test.ts",
    ],
    honestGap: "卷层摘要不符零残留与崩溃只读对账已覆盖；S3 生产级对象存储（BLOB_STORE=s3）与 job_attempt_effects 对账联调待阶段 C 合流及独立 S3 环境实测。",
  },
  {
    id: "15",
    summary: "大目录分页间撤权或更新先判权再计数，分页以冻结条目为界且失权不占总数",
    stages: ["A", "B", "D"],
    status: "partial_pending_phase_bc_merge",
    layers: ["pg_integration", "browser_real"],
    evidenceFiles: [
      "apps/scheduler/src/shared-asset-consistency.integration.test.ts",
      "apps/scheduler/src/shared-asset-phase-d.integration.test.ts",
    ],
    honestGap: "人用目录分页与撤权已由阶段 A #1728/#1730 与 #1733 浏览器实测覆盖；作业侧 list_shared_assets 冻结游标撤权随阶段 B 接线 PR 合流。",
  },
  {
    id: "16",
    summary: "独立复核、知识隔离、试验分支零泄露；只读目录作业无原件路径与补取权限",
    stages: ["B", "C", "D"],
    status: "partial_pending_phase_bc_merge",
    layers: ["unit", "pg_integration"],
    evidenceFiles: [
      "apps/scheduler/src/shared-asset-phase-d.integration.test.ts",
      "PR #1732: apps/scheduler/src/domains/shared-assets/selection-policy.test.ts",
    ],
    honestGap: "知识隔离与 trial 分支零冻结行已在本分支 PG 验证；只读目录作业禁 request_shared_asset 与 verify 独立性白名单随阶段 B/C PR 接线。",
  },
  {
    id: "17",
    summary: "报告引用仅限本 Attempt 已确认交付且保留区块有效申报，拒写未交付候选",
    stages: ["A", "C", "D"],
    status: "partial_pending_phase_bc_merge",
    layers: ["pg_integration"],
    evidenceFiles: [
      "apps/scheduler/src/report-asset-history.integration.test.ts",
      "apps/scheduler/src/shared-asset-phase-d.integration.test.ts",
    ],
    honestGap: "现有冻结来源与保留区块校验已在本分支 PG 覆盖；Attempt 级 job_attempt_effects.status='settled' 硬约束随阶段 C 接线 PR 合流。",
  },
  {
    id: "18",
    summary: "消息附件与目录同版，后续更正分类或改摘要升版均不改写消息引用与历史展示",
    stages: ["A", "D"],
    status: "covered_in_branch",
    layers: ["pg_integration"],
    evidenceFiles: [
      "apps/scheduler/src/shared-asset-history.integration.test.ts",
      "apps/scheduler/src/shared-asset-phase-d.integration.test.ts",
    ],
    honestGap: null,
  },
  {
    id: "19",
    summary: "项目包导出引用、显式原件、缺件拒绝、导回保持归档不进活跃候选且不借已有文件补齐",
    stages: ["A", "D"],
    status: "covered_in_branch",
    layers: ["pg_integration"],
    evidenceFiles: [
      "apps/scheduler/src/transfer/history.integration.test.ts",
      "apps/scheduler/src/shared-asset-phase-d.integration.test.ts",
    ],
    honestGap: null,
  },
  {
    id: "20",
    summary: "Docker 与 Kubernetes(kind) 双运行时实证：发布子树只读隔离、兄弟暂存不可见、并发撤权与重复清理",
    stages: ["C", "D"],
    status: "covered_in_ci_runtime",
    layers: ["docker_real", "kind_k8s_real"],
    evidenceFiles: [
      "packages/runtime-sandbox/src/shared-assets-volume.integration.test.ts",
      "packages/runtime-sandbox/src/shared-assets-on-demand-isolation.integration.test.ts",
      "packages/runtime-sandbox/src/kubernetes-shared-assets-on-demand.integration.test.ts",
      ".github/workflows/ci.yml",
    ],
    honestGap: "CI Linux 运行器实证覆盖本机 Docker 与单节点 kind 集群；远端生产多节点存储类与 S3 慢存储实测仍需独立生产前环境单独取得。",
  },
  {
    id: "21",
    summary: "文本与二进制升版、仅改说明不升版、深页三页窗口、错误重试、撤权清空与焦点接续",
    stages: ["A", "D"],
    status: "covered_in_stacked_pr",
    layers: ["pg_integration", "browser_real"],
    evidenceFiles: [
      "apps/scheduler/src/shared-assets.integration.test.ts",
      "PR #1733: apps/web/src/shared-asset-directory.dom.test.tsx",
    ],
    honestGap: "DOM 回归在 PR #1733，真实浏览器（Ego Chromium）10,000 条深页/明暗/reduced-motion/焦点与撤权实测随阶段 D 验收报告交付。",
  },
  {
    id: "22",
    summary: "重名上传、当前/历史重复、并发提交、传输中断回收与仅写无读权（满额/余量）零泄露拒绝",
    stages: ["A"],
    status: "covered_in_branch",
    layers: ["pg_integration"],
    evidenceFiles: [
      "apps/scheduler/src/shared-asset-consistency.integration.test.ts",
    ],
    honestGap: null,
  },
];

export interface CounterexampleMatrixAuditResult {
  total: number;
  expectedTotal: number;
  missingIds: CounterexampleId[];
  duplicateIds: string[];
  unknownIds: string[];
  byStatus: Record<CoverageStatus, number>;
  pendingPhaseBcIds: CounterexampleId[];
  ciRuntimeIds: CounterexampleId[];
  allIdsAccountedFor: boolean;
}

export function auditCounterexampleMatrix(
  entries: readonly CounterexampleAuditEntry[] = PHASE_D_COUNTEREXAMPLE_MATRIX,
): CounterexampleMatrixAuditResult {
  const expectedSet = new Set<string>(PROPOSAL_COUNTEREXAMPLE_IDS);
  const seen = new Set<string>();
  const duplicateIds: string[] = [];
  const unknownIds: string[] = [];
  const byStatus: Record<CoverageStatus, number> = {
    covered_in_branch: 0,
    covered_in_stacked_pr: 0,
    covered_in_ci_runtime: 0,
    partial_pending_phase_bc_merge: 0,
  };
  const pendingPhaseBcIds: CounterexampleId[] = [];
  const ciRuntimeIds: CounterexampleId[] = [];

  for (const entry of entries) {
    if (seen.has(entry.id)) {
      duplicateIds.push(entry.id);
    } else {
      seen.add(entry.id);
    }
    if (!expectedSet.has(entry.id)) {
      unknownIds.push(entry.id);
    }
    byStatus[entry.status] += 1;
    if (entry.status === "partial_pending_phase_bc_merge") {
      pendingPhaseBcIds.push(entry.id);
    }
    if (entry.layers.includes("docker_real") || entry.layers.includes("kind_k8s_real")) {
      ciRuntimeIds.push(entry.id);
    }
  }

  const missingIds = PROPOSAL_COUNTEREXAMPLE_IDS.filter((id) => !seen.has(id));
  return {
    total: entries.length,
    expectedTotal: PROPOSAL_COUNTEREXAMPLE_IDS.length,
    missingIds,
    duplicateIds,
    unknownIds,
    byStatus,
    pendingPhaseBcIds,
    ciRuntimeIds,
    allIdsAccountedFor:
      missingIds.length === 0
      && duplicateIds.length === 0
      && unknownIds.length === 0
      && entries.length === PROPOSAL_COUNTEREXAMPLE_IDS.length,
  };
}
