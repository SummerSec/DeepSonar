/** Fact-only verify_finding input: consume validated Facts and propose close. No second review. */
import { composeStablePrompt } from "./prompt-prefix-stability.js";

const VERIFY_STATIC_HEADER =
  "根据已落库的结构化 Fact 提交 Finding 收口提案。不要重读源代码、原始制品或 maker 结论做第二次复核。";

const VERIFY_STATIC_PROTOCOL = `协议：
1. 只消费快照中的 finding_id、subject_revision、ownership（source_job_id/source_role）、expected、actual、outcome 与有限 limitations。
2. 普通文本 verdict 不是 Fact；缺结构化 expected/actual 的条目不得当作验证结果。
3. 结构化 Fact 带 expected/actual、outcome=supports，且 finding_id / subject_revision / ownership 匹配时，提案 verdict=confirmed。expected 与 actual 一致是直通示例，不是唯一通过条件。
4. 全量匹配修订的 outcome=refutes 可提案 verdict=refuted；Fact 冲突或预算耗尽由 Scheduler 落库 inconclusive；finding_id 或 subject_revision 不匹配、可修复的 Fact 不足、来源 Job 失败 → verdict=rework，并列出 missing_evidence。outcome 仅 supports|refutes|inconclusive。否定终态仍由 Scheduler fact-first 硬门写入，提案不等于落库。
5. 禁止根据标题、摘要、严重度、结论文本或 artifact 原文重新复核。
6. 快照含 vulnology（Lean 4 形式化验证结果）时，可通过 formal_verified、status、failed_gates 与 correction_hint 查看是否通过形式化验证：当 blocking=true（硬门模式）时不得提案 confirmed，必须提案 verdict=rework 并保留 vulnology:<failed_gate> 及 correction_hint；当 blocking=false（试用兼容模式）时按原有 fact_first 规则收口，并将 formal_verified 与未通过门禁作为诊断参考。

画布 YAML 只提供骨架与引用，不能补齐或覆盖快照字段。`;

export interface VerifyJobPromptOptions {
  attempt: number;
  subject: { id?: string; location?: string | null; artifact_refs?: unknown };
  evidenceJson: string;
  taskGoal: string;
  graphYaml?: string | null;
}

/** 拆分为静态前缀（置顶）与动态当轮数据（置底），确保不同轮次间 Verify 静态协议稳定命中前缀缓存。 */
export function buildVerifyJobPromptParts(opts: VerifyJobPromptOptions): {
  staticPrefix: string[];
  dynamicSuffix: string[];
} {
  return {
    staticPrefix: [VERIFY_STATIC_HEADER, VERIFY_STATIC_PROTOCOL],
    dynamicSuffix: [
      `本轮轮次：第 ${opts.attempt} 轮\n主体身份：${opts.subject.id || "未知"}\n位置：${opts.subject.location || "未知"}\n任务目标：${opts.taskGoal || "未提供"}`,
      `## 本轮冻结 Fact 快照（唯一权威测量集合，与 Scheduler Fact-first 硬门同源）\n\`\`\`json\n${opts.evidenceJson}\n\`\`\``,
      opts.graphYaml ? `任务画布（YAML 摘要）：\n${opts.graphYaml}` : "（无画布快照）",
    ],
  };
}

export function buildVerifyJobPrompt(opts: VerifyJobPromptOptions): string {
  return composeStablePrompt(buildVerifyJobPromptParts(opts)).prompt;
}
