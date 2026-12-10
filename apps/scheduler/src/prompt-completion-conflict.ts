/**
 * #1498：Hub 生成的业务指令可能要求 Worker「不要提交完成信号，由 Hub 收敛」，
 * 与平台统一控制协议（执行结束后必须调用 `mark_job_done`）互斥。Worker 照业务
 * 指令收尾后不会提交完成，Scheduler 只能记成 `AGENT_COMPLETION_UNOBSERVED`，
 * 等于把平台自己拼出的矛盾指令算成 Agent 行为问题。
 *
 * 只做**创建 Worker 之前**的显式冲突识别：命中才算冲突，普通预检失败不得归为这一类。
 * 不改完成门、权限与回执语义。
 *
 * 判定按「子句」而不是整句：前面的否认/引用/条件不能压掉后面独立的明确禁止，
 * 但条件式与顺序式限制（「在核对完成前不要提交…，完毕后再提交」）不算冲突。
 */
const PROHIBITION = "(?:不要|不需要|不用|无需|不得|禁止|请勿)";
/** 允许的极短副词；「再/跳过/等待/依赖/省略/直接/重复」都会改变否定范围（如限次/顺序），不作硬拒绝依据。 */
const ADVERB = "(?:尝试|自行)?";
const SUBMIT_ACTION = "(?:提交|调用|发送|上报|回传)";
/** 仅允许不改变否定对象的指示限定词，绝不用宽泛通配吞掉「包含/带有/空的」等修饰语。 */
const DIRECT_PREFIX = "(?:(?:本轮|当前|最终|任何|该|此)(?:的)?)?";
/** 明确的并列对象前缀（如「Hub 决策或完成信号」），排除「包含/带有/关于」等介词修饰。 */
const COORD_ITEM = "(?:Hub\\s*决策|emit_finding|emit_fact|submit_hub_decision|发现|事实|报告|结果|决策|Artifact|Finding)";
const COORD_JOIN = "\\s*(?:或者|以及|或|及|与|和|、|/)\\s*";
const OBJECT_PREFIX = `(?:${COORD_ITEM}${COORD_JOIN})?${DIRECT_PREFIX}`;
const COMPLETION_OBJECT = "(?:完成信号|完成请求|完成回执|完成提案|mark_job_done)";
/**
 * 完成对象必须处于宾语短语末尾：允许后接子句结束、括号补充、句末语气词，或继续并列另一个明确对象；
 * 若后接「的截图」「日志」「字段」等中心语，说明禁止的是附件/日志而非完成动作，必须放行。
 */
const OBJECT_END = `(?=$|\\s*(?:[（(【\\[）)】\\]！？!?]|(?:即可|就行|就好|吧|了)(?=$|\\s|[（(！？!?])|${COORD_JOIN}${COORD_ITEM}(?=$|\\s|[（(！？!?])))`;
const PROHIBITED_SUBMISSION = new RegExp(
  `${PROHIBITION}${ADVERB}${SUBMIT_ACTION}\\s*${OBJECT_PREFIX}${COMPLETION_OBJECT}${OBJECT_END}`,
  "iu",
);
/** 只限制「重复/多次」的同义改写：只需一次，不是禁止提交。 */
const REPEAT_ONLY = /(?:重复|再次|多次|反复)$/u;
/** 引用/元话语：把别人的话写进提示词、或讨论「不要说这件事」。 */
const META_CUE = /(?:说|写|提到|声称)|[「“"]/u;
/** 条件或顺序：这类限制不是禁止提交，只是要求先后顺序或前置条件满足后仍要提交。 */
const CONDITIONAL_CUE = /(?:前|之前|以前|若|如果|除非|待|直到|一旦)/u;
const CLAUSE_SPLIT = /[。；;，,\n]/u;

export interface CompletionProhibition {
  /** 命中的原文片段，供反馈里指出要改哪一句。 */
  matched: string;
  /** 命中的字段：Worker prompt、role_prompt 或 Hub 合成的角色定义指令。 */
  field: "prompt" | "role_prompt" | "role_definition.instructions_markdown";
}

/** 命中时返回被识别到的片段与字段；未命中返回 null。 */
export function findCompletionProhibition(
  prompt: string,
  rolePrompt?: string | null,
  roleInstructions?: string | null,
): CompletionProhibition | null {
  const fields: Array<[CompletionProhibition["field"], string]> = [
    ["prompt", String(prompt ?? "")],
    ["role_prompt", String(rolePrompt ?? "")],
    ["role_definition.instructions_markdown", String(roleInstructions ?? "")],
  ];
  for (const [field, text] of fields) {
    if (!text) continue;
    for (const clause of text.split(CLAUSE_SPLIT)) {
      const match = PROHIBITED_SUBMISSION.exec(clause);
      if (!match) continue;
      if (META_CUE.test(clause)) continue;
      // 「在…之前」这类条件/顺序限制：不禁止提交，只要求顺序。
      if (CONDITIONAL_CUE.test(clause)) continue;
      const before = clause.slice(0, match.index);
      // 同一子句内的否认直接否掉这个动作（「不是不要提交完成信号」）。
      if (/(?:不是|并非|而不是)/u.test(before)) continue;
      if (/[「“"]\s*$/u.test(before)) continue;
      const verbEnd = before.length + match[0].indexOf("提交");
      if (REPEAT_ONLY.test(clause.slice(0, verbEnd === -1 ? match.index : verbEnd))) continue;
      return { matched: match[0].trim(), field };
    }
  }
  return null;
}
