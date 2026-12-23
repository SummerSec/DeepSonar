export interface KnowledgeFeedbackHint {
  operation: "record_knowledge_feedback";
  usage_ref: string;
  outcome: readonly ["success", "failure", "inapplicable"];
  next_action: readonly ["reuse", "reevaluate", "revise", "merge", "retire"];
  required_fields: readonly ["usage_ref", "outcome", "next_action", "reason", "evidence_refs"];
  optional_fields: readonly ["adopted"];
  evidence_ref_example: {
    kind: "fact";
    ref: "<fact_uuid>";
    content_hash: "<64_hex_sha256>";
  };
  note: string;
}

export const KNOWLEDGE_SEARCH_FEEDBACK_NOTICE =
  "Searching does not create a usage_ref. After read_project_knowledge or pull_skill returns a usage_ref, if you actually apply the knowledge or skill with checkable evidence, rate that usage_ref via record_knowledge_feedback (non-blocking; skip when unused or without evidence).";

export function canRecordKnowledgeFeedback(platformTools: unknown): boolean {
  return Array.isArray(platformTools) && platformTools.includes("record_knowledge_feedback");
}

/**
 * 仅在当前 Job 的冻结快照已授权 `record_knowledge_feedback` 时，在 `usage_ref` 旁返回非阻塞评价提醒。
 * 字段清单严格对齐 `RecordKnowledgeFeedbackPayload`；缺评保持未知，不阻塞主任务完成。
 */
export function buildKnowledgeFeedbackHint(
  usageRef: string,
  platformTools: unknown,
): KnowledgeFeedbackHint | undefined {
  if (!canRecordKnowledgeFeedback(platformTools)) return undefined;
  return {
    operation: "record_knowledge_feedback",
    usage_ref: usageRef,
    outcome: ["success", "failure", "inapplicable"],
    next_action: ["reuse", "reevaluate", "revise", "merge", "retire"],
    required_fields: ["usage_ref", "outcome", "next_action", "reason", "evidence_refs"],
    optional_fields: ["adopted"],
    evidence_ref_example: {
      kind: "fact",
      ref: "<fact_uuid>",
      content_hash: "<64_hex_sha256>",
    },
    note: "Non-blocking reminder: after applying this knowledge or skill with checkable evidence, submit record_knowledge_feedback using this usage_ref, outcome (success|failure|inapplicable), next_action (reuse|reevaluate|revise|merge|retire), non-empty reason, and >=1 evidence_refs entry ({kind: fact|evidence|asset, ref, content_hash}). Set adopted=true only when this task actually applied this exact version; if read-only or unsuitable with evidence, omit adopted (or set false) and use outcome='inapplicable'; if the effect is unclear or no evidence exists, omit the call (missing ratings stay unknown) — never block task completion.",
  };
}
