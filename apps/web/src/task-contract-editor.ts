import { TaskContract as TaskContractSchema, normalizeTaskContract, taskContractWarnings, type TaskContract } from "@deepsonar/shared-types";

export interface ContractFeedbackItem {
  code: string;
  path: string;
  message: string;
  suggestion: string;
}
export interface TaskContractFeedback {
  task_contract_warnings?: ContractFeedbackItem[];
  task_contract_blockers?: ContractFeedbackItem[];
}

/** Empty means deliberately omitted, never an inferred audit or authorization. */
export function parseTaskContractDraft(draft: string): {
  contract?: TaskContract;
  error?: string;
  warnings: ContractFeedbackItem[];
} {
  if (!draft.trim()) return { warnings: [] };
  try {
    const checked = TaskContractSchema.safeParse(JSON.parse(draft));
    if (!checked.success) return {
      error: "契约格式无效，请修正以下字段后提交。",
      warnings: checked.error.issues.map((issue) => ({
        code: issue.code,
        path: issue.path.join(".") || "task_contract",
        message: "字段类型、枚举、版本或结构不符合契约。",
        suggestion: "按共享契约填写，删除未知字段；未知条件不要声明为已验证。",
      })),
    };
    const contract = normalizeTaskContract(checked.data);
    return { contract, warnings: taskContractWarnings(contract) };
  } catch {
    return { error: "契约格式无效：请检查 JSON、字段类型、版本和未知字段。", warnings: [] };
  }
}

export function taskFeedbackItems(feedback: TaskContractFeedback): ContractFeedbackItem[] {
  return [...(feedback.task_contract_blockers ?? []), ...(feedback.task_contract_warnings ?? [])];
}
export interface OutcomeModeNotes {
  base: string;
  bounty?: string;
  loss?: string;
}

/**
 * 普通模式只说明默认行为；赏金限定只在赏金模式出现，
 * 「会移除材料」只在确实已有规则材料时出现，避免首次进入就提示丢失。
 */
export function outcomeModeNotes(outcome?: { mode?: string; rules_status?: string; rule_snapshot?: unknown }): OutcomeModeNotes {
  const bounty = outcome?.mode === "bounty_submission";
  const material = bounty && (outcome?.rules_status === "supplied" || (typeof outcome?.rule_snapshot === "object" && outcome?.rule_snapshot !== null));
  return {
    base: "所有新模板默认「任务自定」，按通用任务标准创建。",
    ...(bounty ? { bounty: "赏金规则只是额外前置筛选，通过准入的候选仍是研究候选，不是高置信提交成果。" } : {}),
    ...(material ? { loss: "切回其它模式会移除已有规则材料，请先保留需要的内容。" } : {}),
  };
}
