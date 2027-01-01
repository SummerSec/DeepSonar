import type { TaskLifecycleStatus } from "../task-lifecycle";

/** UI 投影，不替换后端 Job/Finding/Fact/Report 真相。 */

import type { HumanRequestGuidance } from "@deepsonar/shared-types";

export type TaskActionKind = "human_decision" | "model_repair" | "transient_retry" | "unknown_effect" | "platform_blocker";
export type TaskActionPriority = "critical" | "high" | "normal" | "low";
export type TaskTraceKind = "intent" | "plan" | "capability" | "run" | "evidence" | "decision" | "report";
export type TaskCognitionStatus = "unknown" | "supported" | "conflict" | "refuted" | "needs_human";
export type TaskDeliveryStatus = "none" | "draft" | "stale" | "unverified" | "delivered";

export type TaskOutcomeSummary = {
  objective: string;
  lifecycle: TaskLifecycleStatus;
  lifecycle_reason: string;
  confirmed_count: number;
  pending_verification_count: number;
  needs_human_count: number;
  /** 只含 Facts 的待人工数（卡片点击后落到的就是这份列表）；任务级合计仍看 needs_human_count。 */
  needs_human_fact_count: number;
  /** 汇总中处于待人工状态、未在当前投影中加载的记录数。 */
  unloaded_human_findings?: number;
  unloaded_human_facts?: number;
  conflict_count: number;
  /** 任务级统计聚合状态：服务端聚合不可用时卡片显示「暂不可用」，不误报为 0。 */
  findings_stats_unavailable?: boolean;
  facts_stats_unavailable?: boolean;
  covered_scope: string[];
  uncovered_scope: string[];
  current_report_version: number | null;
  current_report_status: string | null;
  report_stale: boolean;
  report_freshness_unknown?: boolean;
  last_updated_at: string;
};

export type TaskAction = {
  id: string;
  kind: TaskActionKind;
  title: string;
  reason: string;
  impact: string;
  evidence_refs: string[];
  recommended_action: string;
  reversible: boolean;
  next_state: string;
  priority: TaskActionPriority;
  href?: string;
  human_request?: {
    reason: string;
    guidance: HumanRequestGuidance | null;
    guidanceStatus: "loading" | "error" | "available" | "missing";
    detailError?: string;
    detailStatus: "loading" | "error" | "loaded";
    detailVersionMatches: boolean;
    subjectLabel: string;
    subjectKind?: string | null;
  };
};

export type TaskTraceEntry = {
  id: string;
  kind: TaskTraceKind;
  title: string;
  status: string;
  reason: string | null;
  source_refs: string[];
  digest: string | null;
  created_at: string;
};

export type TaskStatusLines = {
  execution: { status: TaskLifecycleStatus; label: string };
  cognition: { status: TaskCognitionStatus; label: string };
  delivery: { status: TaskDeliveryStatus; label: string };
};
